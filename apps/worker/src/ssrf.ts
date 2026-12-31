import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PermanentError } from "./errors.js";

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
];

function isPrivateV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return BLOCKED_V4.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (n & mask) >>> 0 === (v4ToInt(base) & mask) >>> 0;
  });
}

/** IPv6 ni 8 ta 16-bitlik guruhga yoyadi (oxiri nuqtali IPv4 bo'lsa ham). */
function expandV6(ip: string): number[] {
  const dotted = ip.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const n = v4ToInt(dotted[2]!);
    ip = `${dotted[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const parse = (s: string) => (s ? s.split(":").map((x) => parseInt(x, 16)) : []);
  const [head, tail] = ip.split("::") as [string, string | undefined];
  if (tail === undefined) return parse(head);
  const h = parse(head);
  const t = parse(tail);
  return [...h, ...new Array<number>(8 - h.length - t.length).fill(0), ...t];
}

/**
 * IPv6 uchun allowlist: faqat global unicast (2000::/3), undan ham IPv4'ni ichiga
 * yashiradigan tunnel va hujjat diapazonlari chiqarib tashlanadi. Shu sabab ::1,
 * fc00::/7, fe80::/10, ::ffff:a.b.c.d va 64:ff9b::/96 avtomatik rad etiladi.
 */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !isPrivateV4(ip);
  if (family !== 6) return false;
  const g = expandV6(ip.toLowerCase().split("%")[0]!);
  if ((g[0]! & 0xe000) !== 0x2000) return false;
  if (g[0] === 0x2002) return false; // 6to4
  if (g[0] === 0x2001 && g[1]! < 0x0200) return false; // 2001::/23 (Teredo va b.)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // hujjat
  return true;
}

/** Sintaktik tekshiruv: faqat https, userinfo yo'q, standart port, localhost emas. */
export function parseRecordingUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PermanentError("recording_url is not a valid URL");
  }
  if (url.protocol !== "https:") throw new PermanentError("recording_url must use https");
  if (url.username || url.password) throw new PermanentError("recording_url must not contain credentials");
  if (url.port && url.port !== "443") throw new PermanentError("recording_url must use port 443");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new PermanentError("recording_url host is not allowed");
  }
  if (isIP(host.replace(/^\[|\]$/g, "")) && !isPublicAddress(host.replace(/^\[|\]$/g, ""))) {
    throw new PermanentError("recording_url points to a non-public address");
  }
  return url;
}

/**
 * DNS'ni bir marta resolve qilib, barcha manzillar public bo'lsa birinchisini qaytaradi.
 * Ulanish shu IP'ga "pin" qilinadi (DNS rebinding'dan himoya).
 */
export async function resolvePublicAddress(hostname: string): Promise<{ address: string; family: number }> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  if (results.length === 0) throw new PermanentError("recording_url host did not resolve");
  for (const r of results) {
    if (!isPublicAddress(r.address)) throw new PermanentError("recording_url resolves to a non-public address");
  }
  return results[0]!;
}
