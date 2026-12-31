import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { ZodError } from "zod";
import { authenticate } from "./auth.js";
import { HttpError } from "./errors.js";
import { registerPipelineRoutes } from "./routes/pipelines.js";
import { registerContactRoutes } from "./routes/contacts.js";
import { registerLeadRoutes } from "./routes/leads.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";

export interface AppOptions {
  pool: Pool;
  jwtSecret: string;
  logger?: boolean;
}

export function buildApp({ pool, jwtSecret, logger = false }: AppOptions): FastifyInstance {
  const app = Fastify({ logger });

  app.get("/healthz", async () => ({ ok: true }));

  // Imzo raw body ustida tekshiriladi: JSON'ni buffer sifatida olib, rawBody saqlaymiz.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as unknown as { rawBody: Buffer }).rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      done(Object.assign(new Error("invalid JSON"), { statusCode: 400 }), undefined);
    }
  });

  app.addHook("onRequest", async (req) => {
    if (req.url.startsWith("/api/v1/")) {
      req.auth = await authenticate(req.headers.authorization, jwtSecret);
    }
  });

  registerPipelineRoutes(app, pool);
  registerContactRoutes(app, pool);
  registerLeadRoutes(app, pool);
  registerTaskRoutes(app, pool);
  registerWebhookRoutes(app, pool);

  app.setErrorHandler((error, _req, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    if (err instanceof HttpError) {
      return reply.status(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "validation_failed", details: err.issues });
    }
    const pgCode = err.code;
    if (pgCode === "23505") return reply.status(409).send({ error: "duplicate", message: "unique constraint" });
    if (pgCode === "23503") return reply.status(422).send({ error: "reference_not_found", message: "referenced row not found in this organization" });
    if (err.statusCode && err.statusCode < 500) {
      return reply.status(err.statusCode).send({ error: "bad_request", message: err.message });
    }
    app.log.error(err);
    return reply.status(500).send({ error: "internal_error" });
  });

  return app;
}
