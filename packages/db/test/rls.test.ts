import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, withTenant } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const MIGRATOR_URL = requireEnv("MIGRATOR_DATABASE_URL");
const RUNTIME_URL = requireEnv("RUNTIME_DATABASE_URL");

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set to run the RLS tests`);
  return value;
}

let migratorPool: Pool;
let runtimePool: Pool;

interface Tenant {
  orgId: string;
  pipelineId: string;
  stageId: string;
  leadId: string;
}

async function seedTenant(name: string): Promise<Tenant> {
  const orgId = randomUUID();
  const pipelineId = randomUUID();
  const stageId = randomUUID();
  const leadId = randomUUID();
  await withTenant(runtimePool, orgId, async (c) => {
    await c.query("INSERT INTO organizations (id, slug, name) VALUES ($1, $2, $3)", [
      orgId,
      `org-${orgId}`,
      name,
    ]);
    await c.query("INSERT INTO pipelines (organization_id, id, name, is_default) VALUES ($1, $2, 'Main', true)", [
      orgId,
      pipelineId,
    ]);
    await c.query(
      "INSERT INTO stages (organization_id, id, pipeline_id, name) VALUES ($1, $2, $3, 'New')",
      [orgId, stageId, pipelineId],
    );
    await c.query(
      `INSERT INTO leads (organization_id, id, pipeline_id, stage_id, title, source_channel)
       VALUES ($1, $2, $3, $4, $5, 'web_form')`,
      [orgId, leadId, pipelineId, stageId, `lead-of-${name}`],
    );
  });
  return { orgId, pipelineId, stageId, leadId };
}

beforeAll(async () => {
  migratorPool = new pg.Pool({ connectionString: MIGRATOR_URL, max: 2 });
  runtimePool = new pg.Pool({ connectionString: RUNTIME_URL, max: 10 });
  await migrate(migratorPool, join(here, "..", "migrations"));
});

afterAll(async () => {
  await runtimePool?.end();
  await migratorPool?.end();
});

describe("runtime role", () => {
  it("app_runtime is NOSUPERUSER and NOBYPASSRLS", async () => {
    const { rows } = await migratorPool.query(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime'",
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("sees no rows and cannot write without tenant context", async () => {
    const { rows } = await runtimePool.query("SELECT count(*)::int AS n FROM leads");
    expect(rows[0].n).toBe(0);
    await expect(
      runtimePool.query(
        "INSERT INTO companies (organization_id, name) VALUES ($1, 'ghost')",
        [randomUUID()],
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

describe("tenant isolation", () => {
  let a: Tenant;
  let b: Tenant;

  beforeAll(async () => {
    a = await seedTenant("Alpha");
    b = await seedTenant("Beta");
  });

  it("tenant A sees only its own leads", async () => {
    const titles = await withTenant(runtimePool, a.orgId, async (c) => {
      const { rows } = await c.query<{ title: string }>("SELECT title FROM leads ORDER BY title");
      return rows.map((r) => r.title);
    });
    expect(titles).toEqual(["lead-of-Alpha"]);
  });

  it("cannot insert a row into another tenant", async () => {
    await expect(
      withTenant(runtimePool, a.orgId, (c) =>
        c.query("INSERT INTO companies (organization_id, name) VALUES ($1, 'evil')", [b.orgId]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot move an existing row to another tenant via UPDATE (WITH CHECK)", async () => {
    await expect(
      withTenant(runtimePool, a.orgId, (c) =>
        c.query("UPDATE leads SET organization_id = $1 WHERE id = $2", [b.orgId, a.leadId]),
      ),
    ).rejects.toThrow(/row-level security/);
    const survivors = await withTenant(runtimePool, a.orgId, async (c) => {
      const { rows } = await c.query("SELECT id FROM leads WHERE id = $1", [a.leadId]);
      return rows.length;
    });
    expect(survivors).toBe(1);
  });

  it("composite FK rejects a lead referencing another tenant's stage", async () => {
    await expect(
      withTenant(runtimePool, a.orgId, (c) =>
        c.query(
          `INSERT INTO leads (organization_id, pipeline_id, stage_id, title, source_channel)
           VALUES ($1, $2, $3, 'bad-ref', 'web_form')`,
          [a.orgId, a.pipelineId, b.stageId],
        ),
      ),
    ).rejects.toThrow(/foreign key/i);
  });

  it("rolls back the whole transaction on error", async () => {
    await expect(
      withTenant(runtimePool, a.orgId, async (c) => {
        await c.query("INSERT INTO companies (organization_id, name) VALUES ($1, 'temp')", [a.orgId]);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    const n = await withTenant(runtimePool, a.orgId, async (c) => {
      const { rows } = await c.query("SELECT count(*)::int AS n FROM companies WHERE name = 'temp'");
      return rows[0].n as number;
    });
    expect(n).toBe(0);
  });

  it("rejects a non-UUID tenant id before touching the database", async () => {
    await expect(withTenant(runtimePool, "1; DROP TABLE leads", async () => 1)).rejects.toThrow(/UUID/);
  });

  it("200 parallel requests over a small pool never leak across tenants", async () => {
    const tasks = Array.from({ length: 200 }, (_, i) => {
      const t = i % 2 === 0 ? a : b;
      return withTenant(runtimePool, t.orgId, async (c) => {
        const { rows } = await c.query<{ n: number; ctx: string }>(
          "SELECT (SELECT count(*) FROM leads)::int AS n, current_setting('app.tenant_id') AS ctx",
        );
        return { expected: t.orgId, ...rows[0] };
      });
    });
    const results = await Promise.all(tasks);
    for (const r of results) {
      expect(r.ctx).toBe(r.expected);
      expect(r.n).toBe(1);
    }
  });

  it("tenant context does not survive the transaction (no session leak)", async () => {
    await withTenant(runtimePool, a.orgId, async () => undefined);
    const client = await runtimePool.connect();
    try {
      const { rows } = await client.query("SELECT count(*)::int AS n FROM leads");
      expect(rows[0].n).toBe(0);
    } finally {
      client.release();
    }
  });
});

describe("audit_logs", () => {
  it("is append-only: UPDATE and DELETE are rejected", async () => {
    const t = await seedTenant("Audit");
    await withTenant(runtimePool, t.orgId, (c) =>
      c.query(
        "INSERT INTO audit_logs (organization_id, actor_type, action, entity_type) VALUES ($1, 'system', 'test.created', 'lead')",
        [t.orgId],
      ),
    );
    await expect(
      withTenant(runtimePool, t.orgId, (c) => c.query("UPDATE audit_logs SET action = 'x'")),
    ).rejects.toThrow(/append-only/);
    await expect(
      withTenant(runtimePool, t.orgId, (c) => c.query("DELETE FROM audit_logs")),
    ).rejects.toThrow(/append-only/);
  });
});
