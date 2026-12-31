import { withTenant } from "@metasell/db";
import { PermanentError } from "./errors.js";
import { handleAudioIngest, handleWebhookProcess, type Job, type WorkerDeps } from "./handlers.js";

// Bittadan olinadi: lease faqat shu ishga tegishli, navbatda kutib eskirmaydi.
const BATCH = 1;
const LEASE_SECONDS = 900;

export function backoffSeconds(attempt: number): number {
  return Math.min(3600, 5 * 2 ** Math.max(0, attempt - 1));
}

async function dispatch(deps: WorkerDeps, job: Job): Promise<void> {
  if (job.kind === "webhook.process") return handleWebhookProcess(deps, job);
  await handleAudioIngest(deps, job);
}

/** Bitta partiyani bajaradi, bajarilgan ishlar sonini qaytaradi. */
export async function runOnce(deps: WorkerDeps): Promise<number> {
  const { rows: jobs } = await deps.pool.query<Job>("SELECT * FROM claim_jobs($1, $2)", [BATCH, LEASE_SECONDS]);

  for (const job of jobs) {
    let status = "done";
    let error: string | null = null;
    let delay = 0;
    try {
      // Worker jarayoni qulab, lease tugashi bilan qayta olingan "zaharli" ish.
      if (job.attempts > job.max_attempts) throw new PermanentError("max attempts exceeded (worker crashed or timed out)");
      await dispatch(deps, job);
    } catch (e) {
      error = (e as Error).message.slice(0, 1000);
      const permanent = e instanceof PermanentError;
      status = permanent || job.attempts >= job.max_attempts ? "failed" : "queued";
      delay = backoffSeconds(job.attempts);
    }
    await withTenant(deps.pool, job.organization_id, (c) =>
      c.query(
        `UPDATE jobs SET status = $2, last_error = $3, locked_until = NULL,
                run_at = CASE WHEN $2 = 'queued' THEN now() + make_interval(secs => $4) ELSE run_at END
         WHERE id = $1`,
        [job.id, status, error, delay],
      ),
    );
  }
  return jobs.length;
}
