-- Metasell CRM — 0002_ingest: webhook inbox, endpoint secretlari, job queue.
-- Queue Postgres'da (SKIP LOCKED). Cross-tenant ishlar faqat SECURITY DEFINER
-- funksiyalar orqali. Ular jadval egasi (migrator) nomidan ishlaydi, shuning uchun
-- webhook_endpoints va jobs'da FORCE yo'q; app_runtime baribir RLS bilan cheklanadi.

CREATE TABLE webhook_endpoints (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    provider        TEXT NOT NULL CHECK (provider IN ('meta', 'telegram', 'onlinepbx', 'sipuni', 'utel', 'binotel', 'web_form')),
    signing_secret  TEXT NOT NULL CHECK (length(signing_secret) >= 16),
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);

CREATE TABLE webhook_inbox (
    organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id                 UUID NOT NULL DEFAULT gen_random_uuid(),
    endpoint_id        UUID NOT NULL,
    provider           TEXT NOT NULL,
    external_event_id  TEXT NOT NULL,
    payload_json       JSONB NOT NULL,
    status             TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processed', 'failed')),
    error              TEXT,
    received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at       TIMESTAMPTZ,
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, provider, external_event_id),
    FOREIGN KEY (organization_id, endpoint_id) REFERENCES webhook_endpoints(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL CHECK (kind IN ('webhook.process', 'audio.ingest')),
    payload_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
    status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts        INT NOT NULL DEFAULT 0,
    max_attempts    INT NOT NULL DEFAULT 5,
    run_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_until    TIMESTAMPTZ,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_jobs_ready ON jobs (status, run_at);

-- RLS (FORCE yo'q: egasi bo'lgan SECURITY DEFINER funksiyalar uchun)
ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_inbox FORCE ROW LEVEL SECURITY;
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY webhook_endpoints_tenant_isolation ON webhook_endpoints TO app_runtime
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY webhook_inbox_tenant_isolation ON webhook_inbox TO app_runtime
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY jobs_tenant_isolation ON jobs TO app_runtime
  USING (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Endpoint ID bo'yicha (tenant kontekstisiz) minimal ma'lumot: webhook qabul qilishda.
CREATE FUNCTION resolve_webhook_endpoint(p_id UUID)
RETURNS TABLE (organization_id UUID, provider TEXT, signing_secret TEXT, is_active BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT e.organization_id, e.provider, e.signing_secret, e.is_active
  FROM webhook_endpoints e WHERE e.id = p_id
$$;

-- Worker: bajarilishga tayyor ishlarni lease bilan oladi (barcha tenantlar bo'yicha).
CREATE FUNCTION claim_jobs(p_limit INT, p_lease_seconds INT)
RETURNS SETOF jobs
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT j.id FROM jobs j
    WHERE (j.status = 'queued' AND j.run_at <= now())
       OR (j.status = 'running' AND j.locked_until < now())
    ORDER BY j.run_at
    FOR UPDATE SKIP LOCKED
    LIMIT p_limit
  )
  UPDATE jobs j
  SET status = 'running',
      attempts = j.attempts + 1,
      locked_until = now() + make_interval(secs => p_lease_seconds)
  FROM picked
  WHERE j.id = picked.id
  RETURNING j.*;
END
$$;

REVOKE ALL ON FUNCTION resolve_webhook_endpoint(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_jobs(INT, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION resolve_webhook_endpoint(UUID) TO app_runtime;
GRANT EXECUTE ON FUNCTION claim_jobs(INT, INT) TO app_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_endpoints, webhook_inbox, jobs TO app_runtime;
