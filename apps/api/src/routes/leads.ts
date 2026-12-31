import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "@metasell/db";
import { CreateLeadSchema, KanbanQuerySchema, MoveLeadSchema, uuid } from "@metasell/contracts";
import { requirePermission } from "../auth.js";
import { HttpError } from "../errors.js";
import { evaluateRequirements, splitPatch } from "../requirements.js";

export function registerLeadRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/api/v1/leads", { preHandler: requirePermission("leads:write") }, async (req, reply) => {
    const body = CreateLeadSchema.parse(req.body);
    const auth = req.auth!;
    const row = await withTenant(pool, auth.orgId, async (c) => {
      const { rows: st } = await c.query("SELECT pipeline_id FROM stages WHERE id = $1", [body.stage_id]);
      if (!st[0]) throw new HttpError(422, "stage_not_found");
      if (st[0].pipeline_id !== body.pipeline_id) throw new HttpError(422, "stage_other_pipeline");
      const { rows } = await c.query(
        `INSERT INTO leads (organization_id, pipeline_id, stage_id, contact_id, owner_id, title, amount, currency,
                            source_channel, source_ref_id)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, pipeline_id, stage_id, contact_id, owner_id, title, amount, currency, source_channel, board_position, created_at`,
        [
          body.pipeline_id, body.stage_id, body.contact_id ?? null, body.owner_id ?? null,
          body.title, body.amount, body.currency, body.source_channel, body.source_ref_id ?? null,
        ],
      );
      await c.query(
        `INSERT INTO audit_logs (organization_id, actor_user_id, actor_type, action, entity_type, entity_id)
         VALUES (current_setting('app.tenant_id')::uuid, $1, 'user', 'lead.created', 'lead', $2)`,
        [auth.userId, rows[0].id],
      );
      return rows[0];
    });
    return reply.status(201).send(row);
  });

  app.get("/api/v1/leads/:id", { preHandler: requirePermission("leads:read") }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const row = await withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows } = await c.query("SELECT * FROM leads WHERE id = $1 AND deleted_at IS NULL", [id]);
      return rows[0];
    });
    if (!row) throw new HttpError(404, "lead_not_found");
    return row;
  });

  app.get("/api/v1/kanban", { preHandler: requirePermission("leads:read") }, async (req) => {
    const q = KanbanQuerySchema.parse(req.query);
    return withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows: stages } = await c.query(
        `SELECT s.id, s.name, s.stage_type, s.sort_order,
                (SELECT count(*)::int FROM leads l WHERE l.stage_id = s.id AND l.deleted_at IS NULL) AS total_count
         FROM stages s WHERE s.pipeline_id = $1 ORDER BY s.sort_order`,
        [q.pipeline_id],
      );
      const { rows: items } = await c.query(
        `SELECT id, stage_id, title, amount, currency, owner_id, board_position FROM (
           SELECT l.*, row_number() OVER (PARTITION BY l.stage_id ORDER BY l.board_position, l.id) AS rn
           FROM leads l WHERE l.pipeline_id = $1 AND l.deleted_at IS NULL
         ) x WHERE rn <= $2 ORDER BY board_position, id`,
        [q.pipeline_id, q.per_stage],
      );
      return {
        stages: stages.map((s) => ({
          ...s,
          items: items.filter((i) => i.stage_id === s.id),
        })),
      };
    });
  });

  app.post("/api/v1/leads/:id/move", { preHandler: requirePermission("leads:write") }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const body = MoveLeadSchema.parse(req.body);
    const auth = req.auth!;
    const { columns, custom } = splitPatch(body.field_patch);

    return withTenant(pool, auth.orgId, async (c) => {
      const { rows: lr } = await c.query(
        "SELECT * FROM leads WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        [id],
      );
      const lead = lr[0];
      if (!lead) throw new HttpError(404, "lead_not_found");

      const { rows: sr } = await c.query("SELECT id, pipeline_id, stage_type FROM stages WHERE id = $1", [body.to_stage_id]);
      const stage = sr[0];
      if (!stage) throw new HttpError(422, "stage_not_found");
      if (stage.pipeline_id !== lead.pipeline_id) throw new HttpError(422, "stage_other_pipeline");

      const changingStage = lead.stage_id !== body.to_stage_id;
      if (changingStage) {
        const { rows: reqs } = await c.query(
          "SELECT field_key, rule_type, rule_config, error_message FROM stage_requirements WHERE stage_id = $1",
          [body.to_stage_id],
        );
        const merged = { ...lead, ...columns };
        const customMerged = { ...(lead.custom_data as Record<string, unknown>), ...custom };
        const missing = await evaluateRequirements(c, lead.id, merged, customMerged, reqs as never);
        if (missing.length) {
          throw new HttpError(422, "stage_requirements_not_met", "Stage requirements not met", { missing_fields: missing });
        }
      }

      const { rows: updated } = await c.query(
        `UPDATE leads SET
           stage_id = $2,
           board_position = $3,
           stage_entered_at = CASE WHEN $4::boolean THEN now() ELSE stage_entered_at END,
           closed_at = CASE WHEN $5 = 'open' THEN NULL ELSE COALESCE(closed_at, now()) END,
           amount = COALESCE($6, amount),
           loss_reason = COALESCE($7, loss_reason),
           title = COALESCE($8, title),
           currency = COALESCE($9, currency),
           custom_data = custom_data || $10::jsonb,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          lead.id, body.to_stage_id, body.board_position, changingStage, stage.stage_type,
          columns.amount ?? null, columns.loss_reason ?? null, columns.title ?? null, columns.currency ?? null,
          JSON.stringify(custom),
        ],
      );

      if (changingStage) {
        await c.query(
          `INSERT INTO activities (organization_id, lead_id, actor_user_id, activity_type, payload_json)
           VALUES (current_setting('app.tenant_id')::uuid, $1, $2, 'stage_change', $3::jsonb)`,
          [lead.id, auth.userId, JSON.stringify({ from: lead.stage_id, to: body.to_stage_id })],
        );
      }
      await c.query(
        `INSERT INTO audit_logs (organization_id, actor_user_id, actor_type, action, entity_type, entity_id, diff_json)
         VALUES (current_setting('app.tenant_id')::uuid, $1, 'user', 'lead.moved', 'lead', $2, $3::jsonb)`,
        [auth.userId, lead.id, JSON.stringify({ from: lead.stage_id, to: body.to_stage_id })],
      );
      return updated[0];
    });
  });
}
