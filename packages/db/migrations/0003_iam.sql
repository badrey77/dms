-- 0003 IAM (Phase 0 slice): users, BFF sessions, ACL objects (D-02, D-08, D-32, D-35).
-- Groups, roles and ACL editing arrive in Phase 2.

CREATE TABLE "user" (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  oidc_issuer   text NOT NULL,
  oidc_subject  text NOT NULL,
  email         citext,
  display_name  text NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  last_login_at timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, oidc_subject)
);
CREATE TRIGGER user_updated_at BEFORE UPDATE ON "user" FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('"user"');

-- Server-side web sessions (D-08). The cookie carries a random token; only its sha256 is stored.
-- Tokens are encrypted at rest (AES-256-GCM, app-side).
CREATE TABLE web_session (
  tenant_id           uuid NOT NULL REFERENCES tenant (id),
  id                  uuid NOT NULL,
  token_hash          bytea NOT NULL UNIQUE,
  user_id             uuid NOT NULL,
  csrf_token          text NOT NULL,
  access_token_enc    text,
  refresh_token_enc   text,
  id_token_enc        text,
  access_expires_at   timestamptz,
  idle_expires_at     timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  user_agent          text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX web_session_user_idx ON web_session (tenant_id, user_id);
CREATE INDEX web_session_expiry_idx ON web_session (absolute_expires_at);
SELECT create_tenant_table_policy('web_session');

-- Shared ACL objects (D-02). name NULL = private to one resource.
CREATE TABLE acl (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  name       text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX acl_name_uq ON acl (tenant_id, name) WHERE name IS NOT NULL;
SELECT create_tenant_table_policy('acl');

-- Allow-only in v1 (D-02): deny_mask is reserved and must stay 0.
CREATE TABLE acl_entry (
  tenant_id      uuid NOT NULL REFERENCES tenant (id),
  id             uuid NOT NULL,
  acl_id         uuid NOT NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('user', 'group', 'role', 'everyone')),
  principal_id   uuid,
  allow_mask     integer NOT NULL DEFAULT 0 CHECK (allow_mask BETWEEN 0 AND 8191),
  deny_mask      integer NOT NULL DEFAULT 0 CHECK (deny_mask = 0),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, acl_id) REFERENCES acl (tenant_id, id) ON DELETE CASCADE,
  CHECK ((principal_type = 'everyone') = (principal_id IS NULL))
);
CREATE UNIQUE INDEX acl_entry_principal_uq
  ON acl_entry (tenant_id, acl_id, principal_type, coalesce(principal_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX acl_entry_lookup_idx ON acl_entry (tenant_id, principal_type, principal_id) INCLUDE (acl_id, allow_mask);
SELECT create_tenant_table_policy('acl_entry');
