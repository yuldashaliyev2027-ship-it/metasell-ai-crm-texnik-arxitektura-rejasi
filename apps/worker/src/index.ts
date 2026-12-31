import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import pg from "pg";
import { downloadRecording } from "./download.js";
import { LocalObjectStore, S3ObjectStore, type ObjectStore } from "./store.js";
import { transcodeToFlac } from "./transcode.js";
import { runOnce } from "./worker.js";

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return v;
}

function buildStore(): ObjectStore {
  if (process.env.AUDIO_STORE === "s3") {
    const client = new S3Client({
      region: process.env.S3_REGION ?? "us-east-1",
      endpoint: process.env.S3_ENDPOINT,
      forcePathStyle: Boolean(process.env.S3_ENDPOINT), // MinIO
    });
    return new S3ObjectStore(client, need("S3_BUCKET"), need("S3_KMS_KEY_ID"));
  }
  return new LocalObjectStore(process.env.AUDIO_LOCAL_ROOT ?? "./audio");
}

const pool = new pg.Pool({ connectionString: need("RUNTIME_DATABASE_URL"), max: 5 });
const deps = {
  pool,
  store: buildStore(),
  fetchAudio: downloadRecording,
  transcode: transcodeToFlac,
  tmpDir: join(tmpdir(), "metasell-audio"),
};

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { stopping = true; });

while (!stopping) {
  const n = await runOnce(deps).catch((e) => {
    console.error("worker iteration failed:", (e as Error).message);
    return 0;
  });
  if (n === 0) await new Promise((r) => setTimeout(r, 2000));
}
await pool.end();
