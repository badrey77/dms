-- 0002 Tenancy platform tables (D-32, D-35, D-38, D-39).
-- Platform tables have no tenant_id column of their own scope and no RLS. Only the dms_platform role
-- (core/tenancy through Db.platformTx) may touch them; dms_api / dms_worker have no grants.

CREATE TYPE tenant_status AS ENUM ('provisioning', 'active', 'suspended', 'deleting', 'deleted');

CREATE TABLE tenant (
  id                     uuid PRIMARY KEY,
  slug                   citext NOT NULL UNIQUE
                         CHECK (slug ~ '^[a-z][a-z0-9-]{0,30}[a-z0-9]$')
                         CHECK (slug NOT IN ('www', 'api', 'app', 'auth', 'platform', 'admin', 'console', 'static', 'mail', 'status')),
  name                   text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status                 tenant_status NOT NULL DEFAULT 'provisioning',
  plan                   text NOT NULL DEFAULT 'standard',
  oidc_issuer            text,
  oidc_client_id         text,
  oidc_client_secret_ref text,
  org_claim              text,
  kms_key_ref            text,
  settings               jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenant_updated_at BEFORE UPDATE ON tenant FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE tenant_domain (
  domain      citext PRIMARY KEY,
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  kind        text NOT NULL CHECK (kind IN ('subdomain', 'custom')),
  verified_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tenant_domain_tenant_idx ON tenant_domain (tenant_id);

CREATE TABLE tenant_idp (
  id           uuid PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  kind         text NOT NULL CHECK (kind IN ('oidc', 'saml', 'local')),
  alias        text NOT NULL,
  display_name text NOT NULL,
  config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  secret_ref   text,
  enabled      boolean NOT NULL DEFAULT true,
  sync_status  text NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'synced', 'error')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, alias)
);
CREATE TRIGGER tenant_idp_updated_at BEFORE UPDATE ON tenant_idp FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Quotas per tenant (D-38). NULL = unlimited. Plan defaults are applied at provisioning.
CREATE TABLE tenant_quota (
  tenant_id           uuid PRIMARY KEY REFERENCES tenant (id),
  storage_bytes       bigint,
  documents           bigint,
  users               integer,
  ocr_pages_per_month integer,
  max_file_bytes      bigint NOT NULL DEFAULT 2147483648,
  files_per_batch     integer NOT NULL DEFAULT 500,
  ingest_concurrency  integer NOT NULL DEFAULT 4,
  api_rate_per_minute integer NOT NULL DEFAULT 1200,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tenant_quota_updated_at BEFORE UPDATE ON tenant_quota FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Operator and provisioning actions (D-37). Insert-only; its own hash chain arrives with the sealer (Phase 2+).
CREATE TABLE platform_audit_event (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_type  text NOT NULL CHECK (actor_type IN ('platform_operator', 'system', 'cli')),
  actor_id    text,
  action      text NOT NULL,
  tenant_id   uuid,
  target_type text,
  target_id   text,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  request_id  text
);
CREATE INDEX platform_audit_event_tenant_idx ON platform_audit_event (tenant_id, occurred_at);

CREATE FUNCTION reject_mutation() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION '% is insert-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER platform_audit_event_immutable BEFORE UPDATE OR DELETE ON platform_audit_event
  FOR EACH ROW EXECUTE FUNCTION reject_mutation();

GRANT SELECT, INSERT, UPDATE, DELETE ON tenant, tenant_domain, tenant_idp, tenant_quota TO dms_platform;
GRANT SELECT, INSERT ON platform_audit_event TO dms_platform;
