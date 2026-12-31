import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "@metasell/db";
import { CreateContactSchema, normalizePhone, uuid } from "@metasell/contracts";
import { requirePermission } from "../auth.js";
import { HttpError } from "../errors.js";

export function registerContactRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/api/v1/contacts", { preHandler: requirePermission("contacts:write") }, async (req, reply) => {
    const body = CreateContactSchema.parse(req.body);
    const phone = body.phone ? normalizePhone(body.phone) : null;
    if (body.phone && !phone) throw new HttpError(422, "invalid_phone");

    const row = await withTenant(pool, req.auth!.orgId, async (c) => {
      // Dedup 3 daraja: phone (E.164), email (citext), messenger id.
      const checks: [string, unknown][] = [];
      if (phone) checks.push(["phone_e164 = $1", phone]);
      if (body.email) checks.push(["email = $1", body.email]);
      if (body.telegram_id) checks.push(["telegram_id = $1", body.telegram_id]);
      for (const [clause, value] of checks) {
        const { rows } = await c.query(`SELECT id FROM contacts WHERE ${clause} LIMIT 1`, [value]);
        if (rows[0]) throw new HttpError(409, "duplicate_contact", "contact already exists", { existing_id: rows[0].id });
      }
      const { rows } = await c.query(
        `INSERT INTO contacts (organization_id, company_id, full_name, phone_e164, email, telegram_id)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5)
         RETURNING id, full_name, phone_e164, email, telegram_id, company_id, created_at`,
        [body.company_id ?? null, body.full_name, phone, body.email ?? null, body.telegram_id ?? null],
      );
      return rows[0];
    });
    return reply.status(201).send(row);
  });

  app.get("/api/v1/contacts/:id", { preHandler: requirePermission("contacts:read") }, async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const row = await withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows } = await c.query(
        "SELECT id, full_name, phone_e164, email, telegram_id, company_id, created_at FROM contacts WHERE id = $1",
        [id],
      );
      return rows[0];
    });
    if (!row) throw new HttpError(404, "contact_not_found");
    return row;
  });
}
