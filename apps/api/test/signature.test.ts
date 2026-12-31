import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractExternalEventId, verifySignature } from "../src/webhooks/signature.js";

const secret = "s".repeat(32);
const raw = Buffer.from('{"a":1}');
const hex = createHmac("sha256", secret).update(raw).digest("hex");

describe("verifySignature", () => {
  it("meta: requires sha256= HMAC of the raw body", () => {
    expect(verifySignature("meta", { "x-hub-signature-256": `sha256=${hex}` }, raw, secret)).toBe(true);
    expect(verifySignature("meta", { "x-hub-signature-256": `sha256=${hex}` }, Buffer.from('{"a":2}'), secret)).toBe(false);
    expect(verifySignature("meta", {}, raw, secret)).toBe(false);
  });
  it("telegram: compares the secret token", () => {
    expect(verifySignature("telegram", { "x-telegram-bot-api-secret-token": secret }, raw, secret)).toBe(true);
    expect(verifySignature("telegram", { "x-telegram-bot-api-secret-token": "nope" }, raw, secret)).toBe(false);
  });
  it("pbx: hex HMAC", () => {
    expect(verifySignature("sipuni", { "x-signature": hex }, raw, secret)).toBe(true);
    expect(verifySignature("sipuni", { "x-signature": hex.replace(/^./, "g") }, raw, secret)).toBe(false);
  });
});

it("extracts provider event ids", () => {
  expect(extractExternalEventId("telegram", { update_id: 7 }, raw)).toBe("7");
  expect(extractExternalEventId("onlinepbx", { idempotency_key: "k" }, raw)).toBe("k");
  expect(extractExternalEventId("onlinepbx", {}, raw)).toBeNull();
});
