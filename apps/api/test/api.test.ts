import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import { SignJWT } from "jose";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, withTenant } from "@metasell/db";
import { buildApp } from "../src/app.js";
import { AUDIENCE } from "../src/auth.js";

const here = dirname(fileURLToPath(import.meta.url));
function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

const JWT_SECRET = randomBytes(32).toString("hex");
const ALL_PERMS = ["pipelines:read", "pipelines:write", "leads:read", "leads:write", "contacts:read", "contacts:write", "tasks:read", "tasks:write"];

let migratorPool: Pool;
let runtimePool: Pool;
let app: FastifyInstance;

interface Org {
  orgId: string;
  roleId: string;
  userId: string;
  pipelineId: string;
  otherPipelineId: string;
  stageNew: string;
  stageQualified: string;
  stageOther: string;
  token: string;
}

async function token(orgId: string, userId: string, roleId: string, permissions: string[]): Promise<string> {
  return new SignJWT({ org_id: orgId, role_id: roleId, permissions })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setAudience(AUDIENCE)
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(JWT_SECRET));
}

async function seedOrg(name: string): Promise<Org> {
  const orgId = randomUUID();
  const roleId = randomUUID();
  const userId = randomUUID();
  const pipelineId = randomUUID();
  const otherPipelineId = randomUUID();
  const stageNew = randomUUID();
  const stageQualified = randomUUID();
  const stageOther = randomUUID();

  await withTenant(runtimePool, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [orgId, `o-${orgId}`, name]);
    await c.query("INSERT INTO roles (organization_id, id, code, name, permissions) VALUES ($1, $2, 'owner', 'Owner', $3)",
      [orgId, roleId, JSON.stringify(ALL_PERMS)]);
    await c.query("INSERT INTO users (organization_id, id, role_id, email, full_name) VALUES ($1, $2, $3, $4, 'Manager')",
      [orgId, userId, roleId, `m-${userId}@example.test`]);
    await c.query("INSERT INTO pipelines (organization_id, id, name, is_default) VALUES ($1, $2, 'Main', true)", [orgId, pipelineId]);
    await c.query("INSERT INTO pipelines (organization_id, id, name) VALUES ($1, $2, 'Other')", [orgId, otherPipelineId]);
    await c.query("INSERT INTO stages (organization_id, id, pipeline_id, name, sort_order) VALUES ($1, $2, $3, 'New', 1)", [orgId, stageNew, pipelineId]);
    await c.query("INSERT INTO stages (organization_id, id, pipeline_id, name, sort_order, stage_type) VALUES ($1, $2, $3, 'Qualified', 2, 'open')", [orgId, stageQualified, pipelineId]);
    await c.query("INSERT INTO stages (organization_id, id, pipeline_id, name) VALUES ($1, $2, $3, 'Other')", [orgId, stageOther, otherPipelineId]);
    // Qualified bosqichi: amount >= 1000 va kamida bitta vazifa
    await c.query(
      `INSERT INTO stage_requirements (organization_id, stage_id, field_key, rule_type, rule_config, error_message)
       VALUES ($1, $2, 'amount', 'min_value', '{"min": 1000}', '{"uz": "Summa kamida 1000 bo''lishi kerak"}')`,
      [orgId, stageQualified],
    );
    await c.query(
      `INSERT INTO stage_requirements (organization_id, stage_id, field_key, rule_type, rule_config, error_message)
       VALUES ($1, $2, 'cf:budget_source', 'required', '{}', '{"en": "Budget source is required"}')`,
      [orgId, stageQualified],
    );
  });

  return {
    orgId, roleId, userId, pipelineId, otherPipelineId, stageNew, stageQualified, stageOther,
    token: await token(orgId, userId, roleId, ALL_PERMS),
  };
}

const auth = (t: string) => ({ authorization: `Bearer ${t}` });

beforeAll(async () => {
  migratorPool = new pg.Pool({ connectionString: requireEnv("MIGRATOR_DATABASE_URL"), max: 2 });
  runtimePool = new pg.Pool({ connectionString: requireEnv("RUNTIME_DATABASE_URL"), max: 10 });
  await migrate(migratorPool, join(here, "../../../packages/db/migrations"));
  app = buildApp({ pool: runtimePool, jwtSecret: JWT_SECRET });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await runtimePool?.end();
  await migratorPool?.end();
});

describe("auth and RBAC", () => {
  it("rejects requests without a token", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/pipelines" });
    expect(res.statusCode).toBe(401);
  });

  it("rejects a token signed with another secret", async () => {
    const bad = await new SignJWT({ org_id: randomUUID(), role_id: randomUUID(), permissions: ALL_PERMS })
      .setProtectedHeader({ alg: "HS256" }).setSubject(randomUUID()).setAudience(AUDIENCE)
      .setExpirationTime("1h").sign(new TextEncoder().encode(randomBytes(32).toString("hex")));
    const res = await app.inject({ method: "GET", url: "/api/v1/pipelines", headers: auth(bad) });
    expect(res.statusCode).toBe(401);
  });

  it("returns 403 when the permission is missing", async () => {
    const org = await seedOrg("NoLeadsRole");
    const weak = await token(org.orgId, org.userId, org.roleId, ["pipelines:read"]);
    const res = await app.inject({ method: "GET", url: "/api/v1/kanban?pipeline_id=" + org.pipelineId, headers: auth(weak) });
    expect(res.statusCode).toBe(403);
  });
});

describe("contacts", () => {
  it("normalizes the phone to E.164 and rejects a duplicate in another format", async () => {
    const org = await seedOrg("ContactsOrg");
    const first = await app.inject({
      method: "POST", url: "/api/v1/contacts", headers: auth(org.token),
      payload: { full_name: "Ali", phone: "90 123-45-67" },
    });
    expect(first.statusCode).toBe(201);
    expect(first.json().phone_e164).toBe("+998901234567");

    const dup = await app.inject({
      method: "POST", url: "/api/v1/contacts", headers: auth(org.token),
      payload: { full_name: "Ali again", phone: "+998 90 123 45 67" },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().details.existing_id).toBe(first.json().id);
  });

  it("rejects an invalid phone", async () => {
    const org = await seedOrg("BadPhone");
    const res = await app.inject({
      method: "POST", url: "/api/v1/contacts", headers: auth(org.token),
      payload: { full_name: "X", phone: "+998 1" },
    });
    expect(res.statusCode).toBe(422);
  });
});

describe("leads, kanban and stage requirements", () => {
  it("moving into a stage with unmet requirements returns 422 and changes nothing", async () => {
    const org = await seedOrg("MoveOrg");
    const created = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(org.token),
      payload: { pipeline_id: org.pipelineId, stage_id: org.stageNew, title: "Deal 1", source_channel: "web_form", amount: 500 },
    });
    expect(created.statusCode).toBe(201);
    const leadId = created.json().id;

    const blocked = await app.inject({
      method: "POST", url: `/api/v1/leads/${leadId}/move`, headers: auth(org.token),
      payload: { to_stage_id: org.stageQualified, board_position: 10 },
    });
    expect(blocked.statusCode).toBe(422);
    const missing = blocked.json().details.missing_fields as { field_key: string; message: string }[];
    expect(missing.map((m) => m.field_key).sort()).toEqual(["amount", "cf:budget_source"]);
    expect(missing.find((m) => m.field_key === "amount")!.message).toContain("1000");

    const still = await app.inject({ method: "GET", url: `/api/v1/leads/${leadId}`, headers: auth(org.token) });
    expect(still.json().stage_id).toBe(org.stageNew);
  });

  it("moves when field_patch satisfies the requirements, and kanban reflects it", async () => {
    const org = await seedOrg("MoveOkOrg");
    const created = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(org.token),
      payload: { pipeline_id: org.pipelineId, stage_id: org.stageNew, title: "Deal 2", source_channel: "telegram" },
    });
    const leadId = created.json().id;

    const moved = await app.inject({
      method: "POST", url: `/api/v1/leads/${leadId}/move`, headers: auth(org.token),
      payload: {
        to_stage_id: org.stageQualified,
        board_position: 5,
        field_patch: { amount: 2500, "cf:budget_source": "referral" },
      },
    });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().stage_id).toBe(org.stageQualified);
    expect(Number(moved.json().amount)).toBe(2500);
    expect(moved.json().custom_data.budget_source).toBe("referral");

    const kb = await app.inject({ method: "GET", url: `/api/v1/kanban?pipeline_id=${org.pipelineId}`, headers: auth(org.token) });
    const stages = kb.json().stages as { id: string; total_count: number; items: { id: string }[] }[];
    expect(stages.find((s) => s.id === org.stageQualified)!.items.map((i) => i.id)).toEqual([leadId]);
    expect(stages.find((s) => s.id === org.stageNew)!.total_count).toBe(0);
  });

  it("rejects a stage from another pipeline", async () => {
    const org = await seedOrg("CrossPipe");
    const created = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(org.token),
      payload: { pipeline_id: org.pipelineId, stage_id: org.stageNew, title: "Deal 3", source_channel: "sip" },
    });
    const res = await app.inject({
      method: "POST", url: `/api/v1/leads/${created.json().id}/move`, headers: auth(org.token),
      payload: { to_stage_id: org.stageOther, board_position: 0 },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe("stage_other_pipeline");
  });

  it("another tenant cannot see or move the lead", async () => {
    const a = await seedOrg("TenantA");
    const b = await seedOrg("TenantB");
    const created = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(a.token),
      payload: { pipeline_id: a.pipelineId, stage_id: a.stageNew, title: "Secret", source_channel: "web_form" },
    });
    const id = created.json().id;
    const read = await app.inject({ method: "GET", url: `/api/v1/leads/${id}`, headers: auth(b.token) });
    expect(read.statusCode).toBe(404);
    const move = await app.inject({
      method: "POST", url: `/api/v1/leads/${id}/move`, headers: auth(b.token),
      payload: { to_stage_id: b.stageNew, board_position: 0 },
    });
    expect(move.statusCode).toBe(404);
  });

  it("kanban respects the per_stage limit", async () => {
    const org = await seedOrg("Limit");
    for (let i = 0; i < 3; i++) {
      await app.inject({
        method: "POST", url: "/api/v1/leads", headers: auth(org.token),
        payload: { pipeline_id: org.pipelineId, stage_id: org.stageNew, title: `L${i}`, source_channel: "web_form" },
      });
    }
    const kb = await app.inject({ method: "GET", url: `/api/v1/kanban?pipeline_id=${org.pipelineId}&per_stage=2`, headers: auth(org.token) });
    const newCol = (kb.json().stages as { id: string; total_count: number; items: unknown[] }[]).find((s) => s.id === org.stageNew)!;
    expect(newCol.total_count).toBe(3);
    expect(newCol.items).toHaveLength(2);
  });
});

describe("tasks and today", () => {
  it("shows overdue and today's tasks and buckets unanswered leads", async () => {
    const org = await seedOrg("TodayOrg");
    const lead = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(org.token),
      payload: { pipeline_id: org.pipelineId, stage_id: org.stageNew, title: "Fresh", source_channel: "web_form", owner_id: org.userId },
    });
    expect(lead.statusCode).toBe(201);

    const past = new Date(Date.now() - 3 * 3600_000).toISOString();
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    await app.inject({ method: "POST", url: "/api/v1/tasks", headers: auth(org.token),
      payload: { lead_id: lead.json().id, assignee_id: org.userId, title: "Old call", due_at: past } });
    await app.inject({ method: "POST", url: "/api/v1/tasks", headers: auth(org.token),
      payload: { assignee_id: org.userId, title: "Soon", due_at: future } });

    const res = await app.inject({ method: "GET", url: "/api/v1/today", headers: auth(org.token) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.overdue_tasks.map((t: { title: string }) => t.title)).toEqual(["Old call"]);
    expect(body.today_tasks.map((t: { title: string }) => t.title)).toContain("Soon");
    expect(body.unanswered_leads.under_5m.map((l: { title: string }) => l.title)).toEqual(["Fresh"]);
  });

  it("requires has_task before a stage that needs an open task", async () => {
    // has_task qoidasini to'g'ridan-to'g'ri tekshiramiz (evaluateRequirements orqali)
    const org = await seedOrg("HasTask");
    await withTenant(runtimePool, org.orgId, async (c) => {
      await c.query(
        `INSERT INTO stage_requirements (organization_id, stage_id, field_key, rule_type, error_message)
         VALUES ($1, $2, 'task', 'has_task', '{"en": "Open task needed"}')`,
        [org.orgId, org.stageNew],
      );
    });
    const lead = await app.inject({
      method: "POST", url: "/api/v1/leads", headers: auth(org.token),
      payload: { pipeline_id: org.pipelineId, stage_id: org.stageQualified, title: "T", source_channel: "web_form", amount: 5000 },
    });
    // Qualified'dan New'ga o'tish: New'da has_task talabi bor
    const res = await app.inject({
      method: "POST", url: `/api/v1/leads/${lead.json().id}/move`, headers: auth(org.token),
      payload: { to_stage_id: org.stageNew, board_position: 0 },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().details.missing_fields[0].rule_type).toBe("has_task");
  });
});
