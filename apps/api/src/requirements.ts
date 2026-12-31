import type { PoolClient } from "pg";
import type { MissingField } from "@metasell/contracts";
import { HttpError } from "./errors.js";

/** Lead ustunlari bo'yicha field_patch orqali o'zgartirish mumkin bo'lgan maydonlar. */
const PATCHABLE_COLUMNS = new Set(["amount", "loss_reason", "title", "currency"]);

export interface SplitPatch {
  columns: Record<string, unknown>;
  custom: Record<string, unknown>;
}

/** field_patch ni ustun va custom_data (cf:<key>) bo'yicha ajratadi. Noma'lum maydon -> 422. */
export function splitPatch(patch: Record<string, unknown>): SplitPatch {
  const columns: Record<string, unknown> = {};
  const custom: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (key.startsWith("cf:") && key.length > 3) {
      custom[key.slice(3)] = value;
    } else if (PATCHABLE_COLUMNS.has(key)) {
      columns[key] = value;
    } else {
      throw new HttpError(422, "unknown_field", `field ${key} cannot be patched`);
    }
  }
  return { columns, custom };
}

interface RequirementRow {
  field_key: string;
  rule_type: "required" | "min_value" | "regex" | "has_task" | "has_call";
  rule_config: Record<string, unknown>;
  error_message: Record<string, string>;
}

function message(row: RequirementRow): string {
  return row.error_message.uz ?? row.error_message.ru ?? row.error_message.en ?? `${row.field_key}: ${row.rule_type}`;
}

function valueOf(merged: Record<string, unknown>, customMerged: Record<string, unknown>, key: string): unknown {
  return key.startsWith("cf:") ? customMerged[key.slice(3)] : merged[key];
}

/**
 * Bosqich talablarini tekshiradi. merged — lead holati + patch qo'llangan holat.
 * Qaytadigan ro'yxat bo'sh bo'lsa, o'tish ruxsat etiladi.
 */
export async function evaluateRequirements(
  client: PoolClient,
  leadId: string,
  merged: Record<string, unknown>,
  customMerged: Record<string, unknown>,
  requirements: RequirementRow[],
): Promise<MissingField[]> {
  const missing: MissingField[] = [];
  for (const req of requirements) {
    const v = valueOf(merged, customMerged, req.field_key);
    const fail = () => missing.push({ field_key: req.field_key, rule_type: req.rule_type, message: message(req) });

    switch (req.rule_type) {
      case "required":
        if (v === null || v === undefined || (typeof v === "string" && v.trim() === "")) fail();
        break;
      case "min_value": {
        const n = Number(v);
        if (v === null || v === undefined || Number.isNaN(n) || n < Number(req.rule_config.min)) fail();
        break;
      }
      case "regex": {
        const pattern = new RegExp(String(req.rule_config.pattern ?? ""));
        if (v === null || v === undefined || !pattern.test(String(v))) fail();
        break;
      }
      case "has_task": {
        const { rows } = await client.query(
          "SELECT EXISTS (SELECT 1 FROM tasks WHERE lead_id = $1 AND completed_at IS NULL) AS ok",
          [leadId],
        );
        if (!rows[0].ok) fail();
        break;
      }
      case "has_call": {
        const { rows } = await client.query(
          "SELECT EXISTS (SELECT 1 FROM call_recordings WHERE lead_id = $1) AS ok",
          [leadId],
        );
        if (!rows[0].ok) fail();
        break;
      }
    }
  }
  return missing;
}
