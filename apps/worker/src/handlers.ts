import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "@metasell/db";
import { NormalizedCallEventSchema, PBX_PROVIDERS } from "@metasell/contracts";
import { PermanentError } from "./errors.js";
import type { AudioFetcher } from "./download.js";
import type { ObjectStore } from "./store.js";

export interface Job {
  id: string;
  organization_id: string;
  kind: "webhook.process" | "audio.ingest";
  payload_json: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export interface WorkerDeps {
  pool: Pool;
  store: ObjectStore;
  fetchAudio: AudioFetcher;
  transcode: (input: string, output: string) => Promise<void>;
  tmpDir: string;
}

export function audioObjectKey(orgId: string, callId: string): string {
  return `orgs/${orgId}/calls/${callId}.flac`;
}

async function enqueue(c: PoolClient, orgId: string, kind: Job["kind"], payload: unknown): Promise<void> {
  await c.query("INSERT INTO jobs (organization_id, kind, payload_json) VALUES ($1, $2, $3::jsonb)", [
    orgId, kind, JSON.stringify(payload),
  ]);
}

/** Inbox hodisasini qayta ishlaydi: PBX -> call_recordings + audio.ingest. */
export async function handleWebhookProcess(deps: WorkerDeps, job: Job): Promise<void> {
  const inboxId = String(job.payload_json.inbox_id);
  await withTenant(deps.pool, job.organization_id, async (c) => {
    const { rows: [inbox] } = await c.query(
      "SELECT id, provider, payload_json, status FROM webhook_inbox WHERE id = $1 FOR UPDATE",
      [inboxId],
    );
    if (!inbox) throw new PermanentError("inbox event not found");
    if (inbox.status === "processed") return;

    const finish = (status: "processed" | "failed", error: string | null) =>
      c.query("UPDATE webhook_inbox SET status = $2, error = $3, processed_at = now() WHERE id = $1", [
        inboxId, status, error,
      ]);

    if (!(PBX_PROVIDERS as readonly string[]).includes(inbox.provider)) {
      // Meta/Telegram/web_form handler'lari keyingi bosqichda.
      await finish("failed", "handler_not_implemented");
      return;
    }

    const parsed = NormalizedCallEventSchema.safeParse(inbox.payload_json);
    if (!parsed.success) {
      await finish("failed", `invalid_call_event: ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
      return;
    }
    const ev = parsed.data;
    if (ev.pbx_provider !== inbox.provider) {
      await finish("failed", "pbx_provider does not match the endpoint provider");
      return;
    }

    const { rows: [call] } = await c.query(
      `INSERT INTO call_recordings (organization_id, pbx_provider, external_call_id, direction, status,
                                    from_number, to_number, duration_sec, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (organization_id, pbx_provider, external_call_id)
       DO UPDATE SET duration_sec = EXCLUDED.duration_sec, status = EXCLUDED.status
       RETURNING id, audio_object_key`,
      [
        job.organization_id, ev.pbx_provider, ev.external_call_id, ev.direction, ev.status,
        ev.from_e164 ?? null, ev.to_extension ?? null, ev.duration_sec, ev.started_at,
      ],
    );
    if (ev.recording_url && !call.audio_object_key) {
      await enqueue(c, job.organization_id, "audio.ingest", { call_id: call.id, recording_url: ev.recording_url });
    }
    await finish("processed", null);
  });
}

/** Yuklash -> SHA-256 -> dedup -> FLAC -> object store -> call_recordings. */
export async function handleAudioIngest(deps: WorkerDeps, job: Job): Promise<{ deduped: boolean }> {
  const orgId = job.organization_id;
  const callId = String(job.payload_json.call_id);
  const url = String(job.payload_json.recording_url ?? "");

  const existing = await withTenant(deps.pool, orgId, async (c) => {
    const { rows } = await c.query("SELECT id, audio_object_key FROM call_recordings WHERE id = $1", [callId]);
    return rows[0];
  });
  if (!existing) throw new PermanentError("call recording not found");
  if (existing.audio_object_key) return { deduped: false };

  await mkdir(deps.tmpDir, { recursive: true });
  const base = join(deps.tmpDir, randomUUID());
  const original = `${base}.orig`;
  const flac = `${base}.flac`;
  try {
    const { sha256 } = await deps.fetchAudio(url, original);

    // Bir xil audio (shu tenant ichida) qayta kelsa: saqlangan obyekt qayta ishlatiladi, STT/LLM takrorlanmaydi.
    const twin = await withTenant(deps.pool, orgId, async (c) => {
      const { rows } = await c.query(
        "SELECT audio_object_key FROM call_recordings WHERE audio_sha256 = $1 AND audio_object_key IS NOT NULL AND id <> $2 LIMIT 1",
        [Buffer.from(sha256, "hex"), callId],
      );
      return rows[0];
    });

    const key = twin?.audio_object_key ?? audioObjectKey(orgId, callId);
    if (!twin) {
      await deps.transcode(original, flac);
      await deps.store.put(key, flac, "audio/flac");
    }
    await withTenant(deps.pool, orgId, (c) =>
      c.query(
        "UPDATE call_recordings SET audio_object_key = $2, audio_sha256 = $3 WHERE id = $1",
        [callId, key, Buffer.from(sha256, "hex")],
      ),
    );
    return { deduped: Boolean(twin) };
  } finally {
    await rm(original, { force: true });
    await rm(flac, { force: true });
  }
}
