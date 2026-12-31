import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import type { LookupFunction } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseRecordingUrl, resolvePublicAddress } from "./ssrf.js";
import { PermanentError } from "./errors.js";

export interface DownloadResult {
  sha256: string;
  bytes: number;
}

export type AudioFetcher = (url: string, destPath: string) => Promise<DownloadResult>;

export interface TransferOptions {
  maxBytes?: number;
  deadlineMs?: number;
  /** Faqat testlar uchun. */
  port?: number;
  ca?: string;
}

/** Yozuv hali tayyor bo'lmasligi yoki PBX vaqtincha ishlamasligi mumkin: qayta uriniladi. */
function isRetriableStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 425 || status === 429 || status >= 500;
}

/** URL'ni oldindan tekshirilgan IP'dan yuklaydi. Redirect'ga ergashilmaydi. */
export async function transferPinned(
  url: URL,
  pinned: { address: string; family: number },
  destPath: string,
  { maxBytes = 200 * 1024 * 1024, deadlineMs = 300_000, port = 443, ca }: TransferOptions = {},
): Promise<DownloadResult> {
  const signal = AbortSignal.timeout(deadlineMs);
  // TLS sertifikati baribir hostname bo'yicha tekshiriladi.
  const lookup: LookupFunction = (_host, opts, cb) => {
    if (opts.all) cb(null, [{ address: pinned.address, family: pinned.family }]);
    else cb(null, pinned.address, pinned.family);
  };

  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname, port, path: url.pathname + url.search, lookup, ca, signal,
        agent: false, headers: { "user-agent": "metasell-worker/0.1", accept: "audio/*" },
      },
      resolve,
    );
    req.on("error", reject);
    req.end();
  });

  const status = res.statusCode ?? 0;
  if (status !== 200) {
    res.destroy();
    const msg = `recording download returned HTTP ${status}`;
    throw isRetriableStatus(status) ? new Error(msg) : new PermanentError(msg);
  }

  const hash = createHash("sha256");
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      bytes += chunk.length;
      if (bytes > maxBytes) return cb(new PermanentError("recording exceeds size limit"));
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(res, meter, createWriteStream(destPath), { signal });
  return { sha256: hash.digest("hex"), bytes };
}

/** Tashqi PBX yozuvini SSRF himoyasi bilan yuklaydi. */
export const downloadRecording: AudioFetcher = async (rawUrl, destPath) => {
  const url = parseRecordingUrl(rawUrl);
  return transferPinned(url, await resolvePublicAddress(url.hostname), destPath);
};
