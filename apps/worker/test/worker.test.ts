import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, withTenant } from "@metasell/db";
import { buildApp } from "@metasell/api";
import { isPublicAddress, parseRecordingUrl } from "../src/ssrf.js";
import { transferPinned } from "../src/download.js";
import { LocalObjectStore } from "../src/store.js";
import { transcodeToFlac } from "../src/transcode.js";
import { backoffSeconds, runOnce } from "../src/worker.js";
import type { WorkerDeps } from "../src/handlers.js";
import { PermanentError } from "../src/errors.js";

const here = dirname(fileURLToPath(import.meta.url));
function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

describe("SSRF guard", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.9", "172.31.255.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "::ffff:a00:1", "::10.0.0.1", "2002:7f00:1::", "2001:0:1::1"])(
    "blocks %s",
    (ip) => expect(isPublicAddress(ip)).toBe(false),
  );
  it.each(["8.8.8.8", "172.32.0.1", "1.1.1.1", "2606:4700:4700::1111"])("allows %s", (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
  it.each([
    "http://pbx.example/a.mp3",
    "https://localhost/a.mp3",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/a.mp3",
    "https://user:pw@pbx.example/a.mp3",
    "https://pbx.example:8443/a.mp3",
    "file:///etc/passwd",
    "not a url",
  ])("rejects %s", (u) => expect(() => parseRecordingUrl(u)).toThrow(PermanentError));
  it("accepts a normal https recording url", () => {
    expect(parseRecordingUrl("https://pbx.example/rec/9812736.mp3").hostname).toBe("pbx.example");
  });
});

describe("transferPinned (real TLS against a local server)", () => {
  let dir: string;
  let server: Server;
  let port: number;
  let ca: string;
  const body = randomBytes(100_000);
  const local = { address: "127.0.0.1", family: 4 };
  const get = (path: string, opts = {}) =>
    transferPinned(new URL(`https://pbx.example${path}`), local, join(dir, "out"), { port, ca, ...opts });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "tls-test-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=pbx.example",
      "-addext", "subjectAltName=DNS:pbx.example", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
    ca = await readFile(join(dir, "c.pem"), "utf8");
    server = createServer({ key: await readFile(join(dir, "k.pem")), cert: ca }, (req, res) => {
      if (req.url === "/ok") return void res.end(body);
      if (req.url === "/hang") return void res.write("x");
      if (req.url === "/redirect") return void res.writeHead(302, { location: "https://169.254.169.254/" }).end();
      res.writeHead(Number(req.url!.slice(1))).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("streams the file and hashes it", async () => {
    const r = await get("/ok");
    expect(r).toEqual({ sha256: createHash("sha256").update(body).digest("hex"), bytes: body.length });
    expect(await readFile(join(dir, "out"))).toEqual(body);
  });
  it("verifies the certificate", () => expect(get("/ok", { ca: undefined })).rejects.toThrow(/self-signed/));
  it("enforces the size limit", () => expect(get("/ok", { maxBytes: 1000 })).rejects.toThrow(PermanentError));
  it("does not follow redirects", () => expect(get("/redirect")).rejects.toThrow(PermanentError));
  it("enforces a total deadline", () => expect(get("/hang", { deadlineMs: 300 })).rejects.toThrow());
  it.each(["/404", "/503"])("treats %s as retriable", async (p) => {
    const err = await get(p).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(PermanentError);
  });
});

it("ffmpeg refuses a playlist disguised as audio", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pl-test-"));
  try {
    await writeFile(join(dir, "s.wav"), "");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=duration=1", join(dir, "s.wav")]);
    await writeFile(join(dir, "evil.orig"), "ffconcat version 1.0\nfile s.wav\n");
    await expect(transcodeToFlac(join(dir, "evil.orig"), join(dir, "o.flac"))).rejects.toThrow(/whitelist/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("backoff grows and is capped at one hour", () => {
  expect(backoffSeconds(1)).toBe(5);
  expect(backoffSeconds(3)).toBe(20);
  expect(backoffSeconds(50)).toBe(3600);
});

describe("webhook -> call -> audio pipeline", () => {
  let migratorPool: Pool;
  let runtimePool: Pool;
  let app: FastifyInstance;
  let workDir: string;
  let wav: string;
  let storeRoot: string;
  let puts: string[] = [];
  let deps: WorkerDeps;

  beforeAll(async () => {
    migratorPool = new pg.Pool({ connectionString: requireEnv("MIGRATOR_DATABASE_URL"), max: 2 });
    runtimePool = new pg.Pool({ connectionString: requireEnv("RUNTIME_DATABASE_URL"), max: 10 });
    await migrate(migratorPool, join(here, "../../../packages/db/migrations"));
    app = buildApp({ pool: runtimePool, jwtSecret: randomBytes(32).toString("hex") });

    workDir = await mkdtemp(join(tmpdir(), "worker-test-"));
    wav = join(workDir, "stereo.wav");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-ac", "2", "-ar", "8000", wav]);
    storeRoot = join(workDir, "store");
    const local = new LocalObjectStore(storeRoot);
    deps = {
      pool: runtimePool,
      store: { put: async (k, f) => { puts.push(k); await local.put(k, f); } },
      // Tarmoqsiz: PBX o'rniga lokal WAV faylini beradi.
      fetchAudio: async (_url, dest) => {
        const data = await readFile(wav);
        await writeFile(dest, data);
        return { sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length };
      },
      transcode: transcodeToFlac,
      tmpDir: join(workDir, "tmp"),
    };
  });

  afterAll(async () => {
    await app?.close();
    await runtimePool?.end();
    await migratorPool?.end();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  async function seedEndpoint(provider: string): Promise<{ orgId: string; endpointId: string; secret: string }> {
    const orgId = randomUUID();
    const endpointId = randomUUID();
    const secret = randomBytes(24).toString("hex");
    await withTenant(runtimePool, orgId, async (c) => {
      await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, 'W')", [orgId, `w-${orgId}`]);
      await c.query("INSERT INTO webhook_endpoints (organization_id, id, provider, signing_secret) VALUES ($1, $2, $3, $4)",
        [orgId, endpointId, provider, secret]);
    });
    return { orgId, endpointId, secret };
  }

  function callEvent(callId: string, recordingUrl: string) {
    return {
      idempotency_key: `onlinepbx:${callId}`,
      pbx_provider: "onlinepbx",
      external_call_id: callId,
      direction: "inbound",
      status: "answered",
      from_e164: "+998901234567",
      to_extension: "104",
      duration_sec: 248,
      started_at: "2026-12-31T07:10:00Z",
      recording_url: recordingUrl,
    };
  }

  async function sendSigned(ep: { endpointId: string; secret: string }, body: unknown) {
    const raw = JSON.stringify(body);
    return app.inject({
      method: "POST",
      url: `/webhooks/onlinepbx/${ep.endpointId}`,
      headers: { "content-type": "application/json", "x-signature": createHmac("sha256", ep.secret).update(raw).digest("hex") },
      payload: raw,
    });
  }

  it("rejects a bad signature and an unknown endpoint", async () => {
    const ep = await seedEndpoint("onlinepbx");
    const bad = await app.inject({
      method: "POST", url: `/webhooks/onlinepbx/${ep.endpointId}`,
      headers: { "content-type": "application/json", "x-signature": "00" }, payload: "{}",
    });
    expect(bad.statusCode).toBe(401);
    const unknown = await app.inject({
      method: "POST", url: `/webhooks/onlinepbx/${randomUUID()}`,
      headers: { "content-type": "application/json" }, payload: "{}",
    });
    expect(unknown.statusCode).toBe(404);
  });

  it("ingests a call: webhook -> call_recordings -> stereo 16kHz FLAC, and is idempotent", async () => {
    const ep = await seedEndpoint("onlinepbx");
    const ev = callEvent("call_1", "https://pbx.example/rec/1.mp3");

    const first = await sendSigned(ep, ev);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ received: true, duplicate: false });
    const again = await sendSigned(ep, ev);
    expect(again.json()).toEqual({ received: true, duplicate: true });

    // webhook.process, so'ng audio.ingest
    while ((await runOnce(deps)) > 0) { /* navbat bo'shaguncha */ }

    const call = await withTenant(runtimePool, ep.orgId, async (c) => {
      const { rows } = await c.query("SELECT * FROM call_recordings WHERE external_call_id = 'call_1'");
      return rows;
    });
    expect(call).toHaveLength(1);
    expect(call[0].audio_object_key).toBe(`orgs/${ep.orgId}/calls/${call[0].id}.flac`);
    expect(call[0].audio_sha256).toHaveLength(32);

    const stored = join(storeRoot, call[0].audio_object_key);
    expect(existsSync(stored)).toBe(true);
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,sample_rate,channels", "-of", "csv=p=0", stored]).toString();
    expect(probe.trim()).toBe("flac,16000,2");
  });

  it("reuses the stored object when the same audio arrives for another call", async () => {
    const ep = await seedEndpoint("onlinepbx");
    puts = [];
    await sendSigned(ep, callEvent("call_a", "https://pbx.example/rec/a.mp3"));
    while ((await runOnce(deps)) > 0) { /* */ }
    await sendSigned(ep, callEvent("call_b", "https://pbx.example/rec/b.mp3"));
    while ((await runOnce(deps)) > 0) { /* */ }

    const keys = await withTenant(runtimePool, ep.orgId, async (c) => {
      const { rows } = await c.query("SELECT external_call_id, audio_object_key FROM call_recordings ORDER BY external_call_id");
      return rows.map((r) => r.audio_object_key as string);
    });
    expect(keys[0]).toBe(keys[1]);
    expect(puts).toHaveLength(1);
  });

  it("fails permanently on a blocked recording URL (no retries)", async () => {
    const ep = await seedEndpoint("onlinepbx");
    const realDeps: WorkerDeps = {
      ...deps,
      fetchAudio: async (url, dest) => (await import("../src/download.js")).downloadRecording(url, dest),
    };
    await sendSigned(ep, callEvent("call_ssrf", "https://169.254.169.254/latest/meta-data/"));
    while ((await runOnce(realDeps)) > 0) { /* */ }

    const job = await withTenant(runtimePool, ep.orgId, async (c) => {
      const { rows } = await c.query("SELECT status, attempts, last_error FROM jobs WHERE kind = 'audio.ingest'");
      return rows[0];
    });
    expect(job.status).toBe("failed");
    expect(job.attempts).toBe(1);
    expect(job.last_error).toMatch(/non-public/);
  });

  it("marks malformed PBX payloads as failed without crashing the worker", async () => {
    const ep = await seedEndpoint("onlinepbx");
    await sendSigned(ep, { idempotency_key: "bad-1", pbx_provider: "onlinepbx" });
    while ((await runOnce(deps)) > 0) { /* */ }
    const inbox = await withTenant(runtimePool, ep.orgId, async (c) => {
      const { rows } = await c.query("SELECT status, error FROM webhook_inbox");
      return rows[0];
    });
    expect(inbox.status).toBe("failed");
    expect(inbox.error).toMatch(/invalid_call_event/);
  });
});
