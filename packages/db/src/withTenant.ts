import type { Pool, PoolClient } from "pg";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Har bir tenant operatsiyasini BEGIN ... COMMIT ichida, is_local = true bilan
 * app.tenant_id sozlanadi. Transaction pooling'da sessiya darajasidagi SET ishlatilmaydi.
 * Xato bo'lsa ROLLBACK; tenant konteksti tranzaksiya tugagach avtomatik yo'qoladi.
 */
export async function withTenant<T>(
  pool: Pool,
  orgId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID_RE.test(orgId)) {
    throw new Error("withTenant: orgId must be a UUID");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
