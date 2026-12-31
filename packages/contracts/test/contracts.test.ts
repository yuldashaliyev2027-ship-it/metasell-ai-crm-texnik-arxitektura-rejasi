import { describe, expect, it } from "vitest";
import { normalizePhone, CreateLeadSchema, MoveLeadSchema } from "../src/index.js";

describe("normalizePhone", () => {
  it.each([
    ["+998 90 123-45-67", "+998901234567"],
    ["998901234567", "+998901234567"],
    ["8 90 123 45 67", "+998901234567"],
    ["901234567", "+998901234567"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it("returns null for garbage", () => {
    expect(normalizePhone("abc")).toBeNull();
    expect(normalizePhone("+998 1")).toBeNull();
  });
});

describe("schemas", () => {
  it("rejects unknown source channel on lead creation", () => {
    const r = CreateLeadSchema.safeParse({
      pipeline_id: crypto.randomUUID(),
      stage_id: crypto.randomUUID(),
      title: "x",
      source_channel: "fax",
    });
    expect(r.success).toBe(false);
  });

  it("move defaults field_patch to {}", () => {
    const r = MoveLeadSchema.parse({ to_stage_id: crypto.randomUUID(), board_position: 3 });
    expect(r.field_patch).toEqual({});
  });
});
