-- 0023 Phase 7 platform tables (T7.01-T7.07, D-38, D-39). Platform-level: no RLS, dms_platform only
-- (tenants reach them through core/tenancy services). Forward-only.

-- A tenant whose provisioning job exhausted its retries (retryable by an operator).
ALTER TYPE tenant_status ADD VALUE IF NOT EXISTS 'failed';

-- Plan definitions (D-38). `quota` keys: storageBytes, documents, users, ocrPagesPerMonth, maxFileBytes,
-- filesPerBatch, ingestConcurrency, apiRatePerMinute (absent/null = unlimited).
CREATE TABLE tenant_plan (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_-]{1,30}$'),
  name        text NOT NULL,
  description text NOT NULL DEFAULT '',
  quota       jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order  integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenant_plan_updated_at BEFORE UPDATE ON tenant_plan FOR EACH ROW EXECUTE FUNCTION set_updated_at();
INSERT INTO tenant_plan (id, name, description, quota, sort_order) VALUES
  ('trial', 'Trial', '30-day evaluation workspace',
   '{"storageBytes":1073741824,"documents":5000,"users":10,"ocrPagesPerMonth":500,"maxFileBytes":104857600,"filesPerBatch":100,"ingestConcurrency":2,"apiRatePerMinute":600}', 1),
  ('standard', 'Standard', 'Production workspace',
   '{"storageBytes":107374182400,"documents":500000,"users":100,"ocrPagesPerMonth":20000,"maxFileBytes":2147483648,"filesPerBatch":500,"ingestConcurrency":4,"apiRatePerMinute":1200}', 2),
  ('enterprise', 'Enterprise', 'Large organisations',
   '{"storageBytes":null,"documents":null,"users":null,"ocrPagesPerMonth":null,"maxFileBytes":2147483648,"filesPerBatch":500,"ingestConcurrency":8,"apiRatePerMinute":6000}', 3);
ALTER TABLE tenant ADD CONSTRAINT tenant_plan_fk FOREIGN KEY (plan) REFERENCES tenant_plan (id);

-- Provisioning state machine (T7.02): steps already done (idempotent resume), attempts, last error.
ALTER TABLE tenant
  ADD COLUMN provision_steps    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN provision_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN provision_error    text,
  ADD COLUMN suspended_at       timestamptz,
  ADD COLUMN suspended_reason   text;

-- tenant_quota stays the *effective* quota (what enforcement reads, also through tenant_upload_limits).
-- `overrides` lists the per-tenant values an operator set on top of the plan; applying a plan rewrites the
-- columns from plan quota + overrides. `warned` remembers the 80% warnings already sent: {metric: period}.
ALTER TABLE tenant_quota
  ADD COLUMN overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN warned    jsonb NOT NULL DEFAULT '{}'::jsonb;
-- Existing tenants: seed the effective quota from their plan (standard) without losing explicit values.
UPDATE tenant_quota q SET
  storage_bytes = COALESCE(q.storage_bytes, (p.quota ->> 'storageBytes')::bigint),
  documents = COALESCE(q.documents, (p.quota ->> 'documents')::bigint),
  users = COALESCE(q.users, (p.quota ->> 'users')::integer),
  ocr_pages_per_month = COALESCE(q.ocr_pages_per_month, (p.quota ->> 'ocrPagesPerMonth')::integer)
  FROM tenant t JOIN tenant_plan p ON p.id = t.plan WHERE t.id = q.tenant_id;

-- Tenants see their storage limit next to the file limits (T7.04). New column appended: CREATE OR REPLACE is allowed.
CREATE OR REPLACE VIEW tenant_upload_limits WITH (security_barrier) AS
  SELECT q.max_file_bytes, q.files_per_batch, q.storage_bytes, q.documents, q.users
    FROM tenant_quota q
   WHERE q.tenant_id = app_current_tenant();
GRANT SELECT ON tenant_upload_limits TO dms_api, dms_worker;

-- Daily usage (T7.05), one row per tenant and UTC day; the metering job upserts it (api_calls is added to by the API).
CREATE TABLE tenant_usage_daily (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  day           date NOT NULL,
  storage_bytes bigint NOT NULL DEFAULT 0,
  documents     bigint NOT NULL DEFAULT 0,
  users_total   integer NOT NULL DEFAULT 0,
  active_users  integer NOT NULL DEFAULT 0,
  ocr_pages     integer NOT NULL DEFAULT 0,
  ingest_jobs   integer NOT NULL DEFAULT 0,
  api_calls     bigint NOT NULL DEFAULT 0,
  reported_at   timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day)
);

-- Support-access grants (T7.07). requested -> approved (time-boxed) | denied; approved -> revoked | expired (by time).
CREATE TABLE support_access_grant (
  id                 uuid PRIMARY KEY,
  tenant_id          uuid NOT NULL REFERENCES tenant (id),
  requested_by       text NOT NULL,          -- platform operator subject
  requested_by_name  text NOT NULL,
  reason             text NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  status             text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'denied', 'revoked')),
  requested_at       timestamptz NOT NULL DEFAULT now(),
  decided_by         uuid,                   -- tenant user id of the approving admin
  decided_by_name    text,
  decided_at         timestamptz,
  starts_at          timestamptz,
  expires_at         timestamptz,
  revoked_at         timestamptz
);
CREATE INDEX support_access_grant_tenant_idx ON support_access_grant (tenant_id, requested_at DESC);
CREATE INDEX support_access_grant_active_idx ON support_access_grant (requested_by, tenant_id) WHERE status = 'approved';

GRANT SELECT, INSERT, UPDATE, DELETE ON tenant_plan, tenant_usage_daily, support_access_grant TO dms_platform;
