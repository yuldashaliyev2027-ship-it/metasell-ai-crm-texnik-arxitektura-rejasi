-- Metasell CRM — 0001_init
-- 23 jadval, composite (organization_id, id) kalitlari, RLS (USING + WITH CHECK).
-- Migratsiyalar owner (migrator) roli bilan yuritiladi; runtime ilova app_runtime roliga ulanadi.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- Runtime roli: egalik yo'q, RLS'ni chetlab o'tmaydi.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;

-- 1. Organizations (Tenants)
CREATE TABLE organizations (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug            CITEXT NOT NULL UNIQUE,
    name            TEXT NOT NULL,
    locale          TEXT NOT NULL DEFAULT 'uz' CHECK (locale IN ('uz', 'ru', 'en')),
    timezone        TEXT NOT NULL DEFAULT 'Asia/Tashkent',
    plan_code       TEXT NOT NULL DEFAULT 'pro' CHECK (plan_code IN ('trial', 'pro', 'full_pro', 'enterprise')),
    settings_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    data_region     TEXT NOT NULL DEFAULT 'uz-tashkent',
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Roles (per-tenant RBAC)
CREATE TABLE roles (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    code            TEXT NOT NULL, -- 'owner', 'rop', 'manager', 'analyst', 'viewer'
    name            TEXT NOT NULL,
    permissions     JSONB NOT NULL DEFAULT '[]'::jsonb,
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, code)
);

-- 3. Users
CREATE TABLE users (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    role_id         UUID NOT NULL,
    email           CITEXT NOT NULL,
    phone_e164      TEXT,
    full_name       TEXT NOT NULL,
    telegram_id     BIGINT,
    password_hash   TEXT,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    is_online       BOOLEAN NOT NULL DEFAULT false,
    pbx_extension   TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, email),
    FOREIGN KEY (organization_id, role_id) REFERENCES roles(organization_id, id)
);
CREATE INDEX idx_users_org_tg ON users (organization_id, telegram_id) WHERE telegram_id IS NOT NULL;

-- 4. Pipelines
CREATE TABLE pipelines (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    is_default      BOOLEAN NOT NULL DEFAULT false,
    sort_order      INT NOT NULL DEFAULT 0,
    is_archived     BOOLEAN NOT NULL DEFAULT false,
    PRIMARY KEY (organization_id, id)
);

-- 5. Stages
CREATE TABLE stages (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    pipeline_id     UUID NOT NULL,
    name            TEXT NOT NULL,
    color_hex       CHAR(7) NOT NULL DEFAULT '#3B82F6',
    stage_type      TEXT NOT NULL DEFAULT 'open' CHECK (stage_type IN ('open', 'won', 'lost')),
    sort_order      INT NOT NULL DEFAULT 0,
    sla_minutes     INT,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, pipeline_id) REFERENCES pipelines(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_stages_org_pipe_order ON stages (organization_id, pipeline_id, sort_order);

-- 6. Stage Requirements
CREATE TABLE stage_requirements (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    stage_id        UUID NOT NULL,
    field_key       TEXT NOT NULL,
    rule_type       TEXT NOT NULL CHECK (rule_type IN ('required', 'min_value', 'regex', 'has_task', 'has_call')),
    rule_config     JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message   JSONB NOT NULL DEFAULT '{}'::jsonb,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, stage_id) REFERENCES stages(organization_id, id) ON DELETE CASCADE
);

-- 7. Companies
CREATE TABLE companies (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    tax_id_inn      TEXT,
    phone_e164      TEXT,
    email           CITEXT,
    website         TEXT,
    custom_data     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);

-- 8. Contacts
CREATE TABLE contacts (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    company_id      UUID,
    full_name       TEXT NOT NULL,
    phone_e164      TEXT,
    phone_hash      BYTEA,
    email           CITEXT,
    telegram_id     BIGINT,
    instagram_id    TEXT,
    whatsapp_id     TEXT,
    consent_meta    JSONB NOT NULL DEFAULT '{}'::jsonb,
    custom_data     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, company_id) REFERENCES companies(organization_id, id) ON DELETE SET NULL
);
CREATE INDEX idx_contacts_org_phone ON contacts (organization_id, phone_e164) WHERE phone_e164 IS NOT NULL;
CREATE INDEX idx_contacts_org_email ON contacts (organization_id, email) WHERE email IS NOT NULL;
CREATE INDEX idx_contacts_org_tg ON contacts (organization_id, telegram_id) WHERE telegram_id IS NOT NULL;

-- 9. Custom Fields definitions
CREATE TABLE custom_fields (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    entity_type     TEXT NOT NULL CHECK (entity_type IN ('lead', 'contact', 'company')),
    field_key       TEXT NOT NULL,
    label_i18n      JSONB NOT NULL,
    data_type       TEXT NOT NULL CHECK (data_type IN ('text', 'number', 'date', 'select', 'multiselect', 'bool', 'phone', 'url')),
    options_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_required     BOOLEAN NOT NULL DEFAULT false,
    sort_order      INT NOT NULL DEFAULT 0,
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, entity_type, field_key)
);

-- 10. Leads (Deals)
CREATE TABLE leads (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    pipeline_id     UUID NOT NULL,
    stage_id        UUID NOT NULL,
    contact_id      UUID,
    company_id      UUID,
    owner_id        UUID,
    title           TEXT NOT NULL,
    amount          NUMERIC(15, 2) NOT NULL DEFAULT 0,
    currency        CHAR(3) NOT NULL DEFAULT 'UZS',
    source_channel  TEXT NOT NULL,
    source_ref_id   TEXT,
    utm_json        JSONB NOT NULL DEFAULT '{}'::jsonb,
    loss_reason     TEXT,
    first_reply_at  TIMESTAMPTZ,
    stage_entered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at       TIMESTAMPTZ,
    board_position  BIGINT NOT NULL DEFAULT 0,
    custom_data     JSONB NOT NULL DEFAULT '{}'::jsonb,
    external_sync   JSONB NOT NULL DEFAULT '{}'::jsonb,
    deleted_at      TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, pipeline_id) REFERENCES pipelines(organization_id, id),
    FOREIGN KEY (organization_id, stage_id) REFERENCES stages(organization_id, id),
    FOREIGN KEY (organization_id, contact_id) REFERENCES contacts(organization_id, id) ON DELETE SET NULL,
    FOREIGN KEY (organization_id, company_id) REFERENCES companies(organization_id, id) ON DELETE SET NULL,
    FOREIGN KEY (organization_id, owner_id) REFERENCES users(organization_id, id) ON DELETE SET NULL
);
CREATE INDEX idx_leads_kanban ON leads (organization_id, pipeline_id, stage_id, board_position) WHERE deleted_at IS NULL;
CREATE INDEX idx_leads_owner_open ON leads (organization_id, owner_id, created_at DESC) WHERE closed_at IS NULL AND deleted_at IS NULL;
CREATE INDEX idx_leads_custom_gin ON leads USING GIN (custom_data jsonb_path_ops);

-- 11. Activities (Lead timeline)
CREATE TABLE activities (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    lead_id         UUID NOT NULL,
    actor_user_id   UUID,
    activity_type   TEXT NOT NULL CHECK (activity_type IN ('note', 'call', 'sms', 'telegram_msg', 'instagram_msg', 'whatsapp_msg', 'stage_change', 'field_change', 'ai_insight', 'voice_handoff')),
    direction       TEXT CHECK (direction IN ('inbound', 'outbound', 'internal')),
    body_text       TEXT,
    payload_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, lead_id) REFERENCES leads(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_activities_timeline ON activities (organization_id, lead_id, occurred_at DESC);

-- 12. Tasks
CREATE TABLE tasks (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    lead_id         UUID,
    assignee_id     UUID NOT NULL,
    created_by_id   UUID,
    task_type       TEXT NOT NULL DEFAULT 'call' CHECK (task_type IN ('call', 'meeting', 'follow_up', 'message', 'custom')),
    title           TEXT NOT NULL,
    description     TEXT,
    due_at          TIMESTAMPTZ NOT NULL,
    completed_at    TIMESTAMPTZ,
    priority        SMALLINT NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 3),
    source          TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automation', 'ai_next_step', 'missed_call')),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, lead_id) REFERENCES leads(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, assignee_id) REFERENCES users(organization_id, id)
);
CREATE INDEX idx_tasks_today ON tasks (organization_id, assignee_id, due_at) WHERE completed_at IS NULL;

-- 13. Lead Routing Rules
CREATE TABLE lead_routing_rules (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    priority        INT NOT NULL DEFAULT 100,
    match_condition JSONB NOT NULL DEFAULT '{}'::jsonb,
    strategy        TEXT NOT NULL CHECK (strategy IN ('weighted_round_robin', 'least_open_leads', 'online_only_rr')),
    weights_json    JSONB NOT NULL DEFAULT '[]'::jsonb,
    state_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    PRIMARY KEY (organization_id, id)
);

-- 14. Automation Workflows
CREATE TABLE automation_workflows (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    trigger_event   TEXT NOT NULL,
    trigger_filter  JSONB NOT NULL DEFAULT '{}'::jsonb,
    actions_json    JSONB NOT NULL,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    PRIMARY KEY (organization_id, id)
);

-- 15. Criteria Templates
CREATE TABLE criteria_templates (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    name            TEXT NOT NULL,
    pipeline_id     UUID,
    version         INT NOT NULL DEFAULT 1,
    language        TEXT NOT NULL DEFAULT 'uz',
    rubric_json     JSONB NOT NULL,
    is_active       BOOLEAN NOT NULL DEFAULT true,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, name, version)
);

-- 16. Call Recordings
CREATE TABLE call_recordings (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    lead_id         UUID,
    contact_id      UUID,
    user_id         UUID,
    pbx_provider    TEXT NOT NULL,
    external_call_id TEXT NOT NULL,
    direction       TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    status          TEXT NOT NULL CHECK (status IN ('answered', 'missed', 'busy', 'failed', 'voicemail')),
    from_number     TEXT,
    to_number       TEXT,
    duration_sec    INT NOT NULL DEFAULT 0,
    audio_object_key TEXT,
    audio_sha256    BYTEA,
    encryption_key_id TEXT,
    pipeline_status TEXT NOT NULL DEFAULT 'ingested' CHECK (pipeline_status IN ('ingested', 'transcribing', 'evaluating', 'completed', 'failed', 'skipped')),
    started_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, pbx_provider, external_call_id)
);
CREATE INDEX idx_calls_org_started ON call_recordings (organization_id, started_at DESC);
CREATE INDEX idx_calls_org_status ON call_recordings (organization_id, pipeline_status) WHERE pipeline_status IN ('ingested', 'failed');

-- 17. Transcripts
CREATE TABLE transcripts (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    call_id         UUID NOT NULL,
    stt_provider    TEXT NOT NULL,
    detected_lang   TEXT,
    full_text_redacted TEXT NOT NULL,
    segments_json   JSONB NOT NULL,
    pii_entities_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    word_count      INT NOT NULL DEFAULT 0,
    cost_usd        NUMERIC(10, 6) NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, call_id),
    FOREIGN KEY (organization_id, call_id) REFERENCES call_recordings(organization_id, id) ON DELETE CASCADE
);

-- 18. Call Evaluations
CREATE TABLE call_evaluations (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    call_id         UUID NOT NULL,
    template_id     UUID NOT NULL,
    model_id        TEXT NOT NULL,
    total_score     NUMERIC(5, 2) NOT NULL CHECK (total_score BETWEEN 0 AND 100),
    criteria_scores JSONB NOT NULL,
    summary_text    TEXT NOT NULL,
    next_steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    coaching_notes  JSONB NOT NULL DEFAULT '{}'::jsonb,
    sentiment       TEXT CHECK (sentiment IN ('positive', 'neutral', 'negative', 'mixed')),
    talk_ratio_rep  NUMERIC(4, 3),
    deal_risk_level TEXT CHECK (deal_risk_level IN ('low', 'medium', 'high')),
    latency_ms      INT,
    llm_cost_usd    NUMERIC(10, 6) NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, call_id, template_id),
    FOREIGN KEY (organization_id, call_id) REFERENCES call_recordings(organization_id, id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id, template_id) REFERENCES criteria_templates(organization_id, id)
);

-- 19. Voice Agent Sessions
CREATE TABLE voice_agent_sessions (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    call_id         UUID,
    lead_id         UUID,
    livekit_room    TEXT NOT NULL,
    sip_call_id     TEXT,
    language        TEXT NOT NULL DEFAULT 'uz',
    state           TEXT NOT NULL CHECK (state IN ('connecting', 'greeting', 'qualifying', 'faq', 'transferring', 'handed_off', 'completed', 'failed')),
    barge_in_count  INT NOT NULL DEFAULT 0,
    handoff_reason  TEXT,
    handoff_user_id UUID,
    extracted_slots JSONB NOT NULL DEFAULT '{}'::jsonb,
    duration_sec    INT NOT NULL DEFAULT 0,
    cost_usd        NUMERIC(10, 6) NOT NULL DEFAULT 0,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at        TIMESTAMPTZ,
    PRIMARY KEY (organization_id, id)
);

-- 20. Ad Spend Metrics
CREATE TABLE ad_spend_metrics (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    platform        TEXT NOT NULL CHECK (platform IN ('meta_facebook', 'meta_instagram', 'google', 'telegram_ads')),
    external_ad_id  TEXT NOT NULL,
    ad_name         TEXT,
    campaign_name   TEXT,
    metric_date     DATE NOT NULL,
    spend_usd       NUMERIC(12, 2) NOT NULL DEFAULT 0,
    spend_uzs       NUMERIC(15, 2) NOT NULL DEFAULT 0,
    impressions     INT NOT NULL DEFAULT 0,
    clicks          INT NOT NULL DEFAULT 0,
    leads_count     INT NOT NULL DEFAULT 0,
    won_deals_count INT NOT NULL DEFAULT 0,
    revenue_uzs     NUMERIC(15, 2) NOT NULL DEFAULT 0,
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, platform, external_ad_id, metric_date)
);

-- 21. Wiki Articles
CREATE TABLE wiki_articles (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    parent_id       UUID,
    slug            TEXT NOT NULL,
    title           TEXT NOT NULL,
    category        TEXT NOT NULL DEFAULT 'script',
    body_markdown   TEXT NOT NULL,
    version         INT NOT NULL DEFAULT 1,
    is_published    BOOLEAN NOT NULL DEFAULT true,
    updated_by_id   UUID,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, slug)
);

-- 22. Simulator Sessions
CREATE TABLE simulator_sessions (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    id              UUID NOT NULL DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL,
    wiki_article_id UUID,
    persona_config  JSONB NOT NULL,
    messages_json   JSONB NOT NULL DEFAULT '[]'::jsonb,
    final_score     NUMERIC(5, 2),
    feedback_json   JSONB,
    status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'abandoned')),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, user_id) REFERENCES users(organization_id, id)
);

-- 23. Audit Logs (append-only)
CREATE TABLE audit_logs (
    organization_id UUID NOT NULL,
    id              BIGSERIAL,
    actor_user_id   UUID,
    actor_type      TEXT NOT NULL CHECK (actor_type IN ('user', 'api_key', 'mcp_oauth', 'automation', 'system')),
    action          TEXT NOT NULL,
    entity_type     TEXT NOT NULL,
    entity_id       TEXT,
    ip_inet         INET,
    user_agent      TEXT,
    diff_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, id)
);
CREATE INDEX idx_audit_org_time ON audit_logs (organization_id, created_at DESC);

-- Append-only: audit_logs ga UPDATE/DELETE taqiqlanadi (hatto runtime roli uchun ham).
CREATE OR REPLACE FUNCTION audit_logs_block_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END
$$;
CREATE TRIGGER audit_logs_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_block_mutation();

-- ============================================================================
-- RLS: 22 ta tenant jadval + organizations.
-- Har bir jadvalda ENABLE + FORCE, USING va WITH CHECK majburiy.
-- Tenant kontekst: SELECT set_config('app.tenant_id', $1, true) (tranzaksiya ichida).
-- ============================================================================

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY organizations_tenant_isolation ON organizations
    TO app_runtime
    USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DO $$
DECLARE
  t TEXT;
  tenant_tables TEXT[] := ARRAY[
    'roles', 'users', 'pipelines', 'stages', 'stage_requirements', 'companies',
    'contacts', 'custom_fields', 'leads', 'activities', 'tasks', 'lead_routing_rules',
    'automation_workflows', 'criteria_templates', 'call_recordings', 'transcripts',
    'call_evaluations', 'voice_agent_sessions', 'ad_spend_metrics', 'wiki_articles',
    'simulator_sessions', 'audit_logs'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO app_runtime
         USING (organization_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
         WITH CHECK (organization_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t || '_tenant_isolation', t);
  END LOOP;
END
$$;

-- Runtime roli uchun ruxsatlar (RLS baribir cheklaydi).
GRANT USAGE ON SCHEMA public TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime;
