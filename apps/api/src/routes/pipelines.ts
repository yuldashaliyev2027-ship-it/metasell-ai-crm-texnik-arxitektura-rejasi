import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "@metasell/db";
import { StageRequirementSchema, uuid } from "@metasell/contracts";
import { requirePermission } from "../auth.js";
import { HttpError } from "../errors.js";

export function registerPipelineRoutes(app: FastifyInstance, pool: Pool): void {
  app.get("/api/v1/pipelines", { preHandler: requirePermission("pipelines:read") }, async (req) => {
    const orgId = req.auth!.orgId;
    return withTenant(pool, orgId, async (c) => {
      const { rows: pipelines } = await c.query(
        "SELECT id, name, is_default FROM pipelines WHERE NOT is_archived ORDER BY sort_order, name",
      );
      const { rows: stages } = await c.query(
        "SELECT id, pipeline_id, name, stage_type, sort_order, sla_minutes FROM stages ORDER BY sort_order",
      );
      return pipelines.map((p) => ({ ...p, stages: stages.filter((s) => s.pipeline_id === p.id) }));
    });
  });

  app.get("/api/v1/stages/:id/requirements", { preHandler: requirePermission("pipelines:read") }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    return withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows } = await c.query(
        "SELECT id, field_key, rule_type, rule_config, error_message FROM stage_requirements WHERE stage_id = $1",
        [id],
      );
      return rows;
    });
  });

  app.post("/api/v1/stages/:id/requirements", { preHandler: requirePermission("pipelines:write") }, async (req, reply) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const body = StageRequirementSchema.parse(req.body);
    const row = await withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows } = await c.query(
        `INSERT INTO stage_requirements (organization_id, stage_id, field_key, rule_type, rule_config, error_message)
         SELECT organization_id, id, $2, $3, $4, $5 FROM stages WHERE id = $1
         RETURNING id, field_key, rule_type, rule_config, error_message`,
        [id, body.field_key, body.rule_type, JSON.stringify(body.rule_config), JSON.stringify(body.error_message)],
      );
      if (!rows[0]) throw new HttpError(404, "stage_not_found");
      return rows[0];
    });
    return reply.status(201).send(row);
  });
}
