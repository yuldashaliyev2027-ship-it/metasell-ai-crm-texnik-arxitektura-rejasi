import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "@metasell/db";
import { WEBHOOK_PROVIDERS, uuid } from "@metasell/contracts";
import { HttpError } from "../errors.js";
import { extractExternalEventId, verifySignature } from "../webhooks/signature.js";

/**
 * POST /webhooks/:provider/:endpointId
 * Imzo tekshiriladi -> webhook_inbox (idempotent) + webhook.process job -> darhol 200.
 * Og'ir ish worker'da bajariladi (5 soniyalik provayder oynasi uchun).
 */
export function registerWebhookRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/webhooks/:provider/:endpointId", async (req, reply) => {
    const { provider, endpointId } = req.params as { provider: string; endpointId: string };
    if (!(WEBHOOK_PROVIDERS as readonly string[]).includes(provider)) throw new HttpError(404, "not_found");
    const id = uuid.parse(endpointId);

    const { rows: [ep] } = await pool.query(
      "SELECT organization_id, provider, signing_secret, is_active FROM resolve_webhook_endpoint($1)",
      [id],
    );
    if (!ep || !ep.is_active || ep.provider !== provider) throw new HttpError(404, "not_found");

    const raw = req.rawBody;
    if (!raw) throw new HttpError(400, "empty_body");
    if (!verifySignature(provider, req.headers, raw, ep.signing_secret)) {
      throw new HttpError(401, "invalid_signature");
    }

    const externalId = extractExternalEventId(provider, req.body, raw);
    if (!externalId) throw new HttpError(422, "missing_event_id");

    const { inserted } = await withTenant(pool, ep.organization_id, async (c) => {
      const { rows } = await c.query(
        `INSERT INTO webhook_inbox (organization_id, endpoint_id, provider, external_event_id, payload_json)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (organization_id, provider, external_event_id) DO NOTHING
         RETURNING id`,
        [ep.organization_id, id, provider, externalId, JSON.stringify(req.body ?? {})],
      );
      if (!rows[0]) return { inserted: false };
      await c.query(
        `INSERT INTO jobs (organization_id, kind, payload_json) VALUES ($1, 'webhook.process', $2::jsonb)`,
        [ep.organization_id, JSON.stringify({ inbox_id: rows[0].id })],
      );
      return { inserted: true };
    });

    return reply.status(200).send({ received: true, duplicate: !inserted });
  });
}
