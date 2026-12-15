-- 0021 Saved searches (T5.05) and invited users (T5.07).

CREATE TABLE saved_search (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  owner_id    uuid NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  -- The SearchRequest without cursor (q, folderId, filters, fuzzy, sort, limit). Runs with the caller's rights.
  query       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX saved_search_name_uq ON saved_search (tenant_id, owner_id, lower(name));
CREATE TRIGGER saved_search_updated_at BEFORE UPDATE ON saved_search FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('saved_search');

-- Shared with users or groups (read and run; only the owner edits).
CREATE TABLE saved_search_share (
  tenant_id       uuid NOT NULL REFERENCES tenant (id),
  id              uuid NOT NULL,
  saved_search_id uuid NOT NULL,
  principal_type  text NOT NULL CHECK (principal_type IN ('user', 'group')),
  principal_id    uuid NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, saved_search_id, principal_type, principal_id),
  FOREIGN KEY (tenant_id, saved_search_id) REFERENCES saved_search (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX saved_search_share_principal_idx ON saved_search_share (tenant_id, principal_type, principal_id);
SELECT create_tenant_table_policy('saved_search_share');

-- Invited users (T5.07): pre-provisioned before their first login (last_login_at stays null until then).
ALTER TABLE "user" ADD COLUMN invited_at timestamptz;
ALTER TABLE "user" ADD COLUMN invited_by uuid;
ALTER TABLE "user" ADD CONSTRAINT user_invited_by_fk FOREIGN KEY (tenant_id, invited_by) REFERENCES "user" (tenant_id, id);
-- Not unique: existing tenants may hold one person under two subjects (local + brokered). The invitation checks it.
CREATE INDEX user_email_idx ON "user" (tenant_id, email) WHERE email IS NOT NULL;
