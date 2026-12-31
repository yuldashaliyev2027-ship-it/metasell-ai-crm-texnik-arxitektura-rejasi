import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "@metasell/db";
import { CreateTaskSchema } from "@metasell/contracts";
import { requirePermission } from "../auth.js";

export function registerTaskRoutes(app: FastifyInstance, pool: Pool): void {
  app.post("/api/v1/tasks", { preHandler: requirePermission("tasks:write") }, async (req, reply) => {
    const body = CreateTaskSchema.parse(req.body);
    const row = await withTenant(pool, req.auth!.orgId, async (c) => {
      const { rows } = await c.query(
        `INSERT INTO tasks (organization_id, lead_id, assignee_id, created_by_id, task_type, title, description, due_at, priority, source)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5, $6, $7, $8, 'manual')
         RETURNING id, lead_id, assignee_id, task_type, title, due_at, priority, completed_at`,
        [
          body.lead_id ?? null, body.assignee_id, req.auth!.userId, body.task_type,
          body.title, body.description ?? null, body.due_at, body.priority,
        ],
      );
      return rows[0];
    });
    return reply.status(201).send(row);
  });

  /**
   * "Bugun" ish stoli: muddati o'tgan va bugungi vazifalar + javobsiz lidlar
   * (<5 daq, 5–30 daq, 30+ daq). Kun chegarasi org timezone bo'yicha.
   */
  app.get("/api/v1/today", { preHandler: requirePermission("tasks:read") }, async (req) => {
    const auth = req.auth!;
    return withTenant(pool, auth.orgId, async (c) => {
      const { rows: [org] } = await c.query("SELECT timezone FROM organizations WHERE id = $1", [auth.orgId]);
      const tz = org?.timezone ?? "Asia/Tashkent";

      const { rows: tasks } = await c.query(
        `SELECT id, lead_id, title, task_type, priority, due_at FROM tasks
         WHERE assignee_id = $1 AND completed_at IS NULL
           AND due_at < ((date_trunc('day', now() AT TIME ZONE $2) + interval '1 day') AT TIME ZONE $2)
         ORDER BY due_at LIMIT 200`,
        [auth.userId, tz],
      );
      const now = Date.now();
      const overdue = tasks.filter((t) => new Date(t.due_at).getTime() < now);
      const todayTasks = tasks.filter((t) => new Date(t.due_at).getTime() >= now);

      const { rows: waiting } = await c.query(
        `SELECT id, title, stage_id, created_at,
                EXTRACT(EPOCH FROM (now() - created_at))::int AS waiting_sec
         FROM leads
         WHERE owner_id = $1 AND first_reply_at IS NULL AND closed_at IS NULL AND deleted_at IS NULL
         ORDER BY created_at LIMIT 200`,
        [auth.userId],
      );
      const bucket = { under_5m: [] as typeof waiting, m5_to_30m: [] as typeof waiting, over_30m: [] as typeof waiting };
      for (const l of waiting) {
        if (l.waiting_sec < 300) bucket.under_5m.push(l);
        else if (l.waiting_sec < 1800) bucket.m5_to_30m.push(l);
        else bucket.over_30m.push(l);
      }
      return { overdue_tasks: overdue, today_tasks: todayTasks, unanswered_leads: bucket };
    });
  });
}
