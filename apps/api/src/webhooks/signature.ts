import { createHmac, timingSafeEqual, createHash } from "node:crypto";

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

type Headers = Record<string, string | string[] | undefined>;
const header = (h: Headers, name: string): string | undefined => {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * Provayderga xos imzo tekshiruvi (constant-time):
 * - meta:     X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app_secret, raw_body)
 * - telegram: X-Telegram-Bot-Api-Secret-Token = secret
 * - boshqalar (PBX, web_form): X-Signature = HMAC-SHA256(tenant_secret, raw_body) hex
 */
export function verifySignature(provider: string, headers: Headers, rawBody: Buffer, secret: string): boolean {
  if (provider === "telegram") {
    const token = header(headers, "x-telegram-bot-api-secret-token");
    return token !== undefined && safeEqual(token, secret);
  }
  if (provider === "meta") {
    const sig = header(headers, "x-hub-signature-256");
    if (!sig) return false;
    const expected = "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex");
    return safeEqual(sig, expected);
  }
  const sig = header(headers, "x-signature");
  if (!sig) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqual(sig.toLowerCase(), expected);
}

/** Provayderga xos tashqi hodisa ID (idempotency uchun). Topilmasa null. */
export function extractExternalEventId(provider: string, body: unknown, rawBody: Buffer): string | null {
  const b = (body ?? {}) as Record<string, unknown>;
  if (provider === "telegram") {
    return typeof b.update_id === "number" ? String(b.update_id) : null;
  }
  if (provider === "meta") {
    const entry = Array.isArray(b.entry) ? (b.entry[0] as Record<string, unknown> | undefined) : undefined;
    if (entry && entry.id !== undefined && entry.time !== undefined) return `${entry.id}:${entry.time}`;
    return createHash("sha256").update(rawBody).digest("hex");
  }
  if (typeof b.idempotency_key === "string" && b.idempotency_key.length > 0) return b.idempotency_key;
  if (provider === "web_form") return createHash("sha256").update(rawBody).digest("hex");
  return null;
}
