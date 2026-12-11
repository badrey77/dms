-- 0013 Full IAM (T2.01, D-02, D-16, D-32): groups, memberships, roles, role assignments, ACL versioning,
-- the tenant IAM seed (system roles + root ACL "authenticated: Viewer, admins: Owner") and the upgrade of
-- tenants provisioned before Phase 2.

CREATE TABLE "group" (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text,
  -- local = managed in the DMS (admin API); idp = mirrored from the `groups` claim at login/refresh (T2.02).
  source      text NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'idp', 'scim')),
  external_id text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  CHECK ((source = 'local') = (external_id IS NULL))
);
CREATE UNIQUE INDEX group_name_uq ON "group" (tenant_id, lower(name));
CREATE UNIQUE INDEX group_external_uq ON "group" (tenant_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE TRIGGER group_updated_at BEFORE UPDATE ON "group" FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('"group"');

CREATE TABLE group_member (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  group_id   uuid NOT NULL,
  user_id    uuid NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, group_id, user_id),
  FOREIGN KEY (tenant_id, group_id) REFERENCES "group" (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX group_member_user_idx ON group_member (tenant_id, user_id);
SELECT create_tenant_table_policy('group_member');

CREATE TABLE role (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  key         text NOT NULL CHECK (key ~ '^[a-z][a-z0-9-]{1,62}$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text,
  -- D-16 permission keys (catalogue in @dms/domain/iam; unknown keys are ignored by the evaluator).
  permissions text[] NOT NULL DEFAULT '{}',
  system      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key)
);
CREATE TRIGGER role_updated_at BEFORE UPDATE ON role FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('role');

CREATE TABLE user_role (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  user_id    uuid NOT NULL,
  role_id    uuid NOT NULL,
  granted_by uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, role_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, role_id) REFERENCES role (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, granted_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX user_role_role_idx ON user_role (tenant_id, role_id);
SELECT create_tenant_table_policy('user_role');

-- ACL objects get a version (ETag of GET/PUT …/acl) and an update stamp.
ALTER TABLE acl ADD COLUMN row_version integer NOT NULL DEFAULT 0;
ALTER TABLE acl ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
CREATE TRIGGER acl_updated_at BEFORE UPDATE ON acl FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Users: who deactivated them (T2.05).
ALTER TABLE "user" ADD COLUMN deactivated_at timestamptz;
ALTER TABLE "user" ADD COLUMN deactivated_by uuid;
ALTER TABLE "user" ADD COLUMN row_version integer NOT NULL DEFAULT 0;
ALTER TABLE "user" ADD CONSTRAINT user_deactivated_by_fk FOREIGN KEY (tenant_id, deactivated_by) REFERENCES "user" (tenant_id, id);

-- System roles of the current tenant (app.tenant_id), idempotent: inserts missing roles and resets the
-- permissions of system roles to the catalogue. Keep in sync with SYSTEM_ROLES in @dms/domain/iam (tested).
-- Returns the id of the admin role. SECURITY INVOKER: runs under RLS of the caller (dms_api, dms_worker, owner).
CREATE FUNCTION app_seed_tenant_iam() RETURNS uuid
  LANGUAGE plpgsql
  AS $$
DECLARE
  t uuid := app_current_tenant();
  admin_id uuid;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'app_seed_tenant_iam: app.tenant_id is not set'; END IF;
  INSERT INTO role (tenant_id, id, key, name, description, permissions, system)
  SELECT t, gen_random_uuid(), s.key, s.name, s.description, s.permissions, true
    FROM (VALUES
      ('admin', 'Administrator', 'Tenant administration. Owner on the root folder through the root ACL, not by bypass.',
       ARRAY['admin.users','admin.roles','admin.acls','admin.templates','admin.volumes','admin.pipeline','admin.workflows',
             'capture.review','audit.read','acl.break_glass','ingest.read','ingest.admin']),
      ('indexer', 'Indexer', 'Reviews and indexes captured documents.', ARRAY['capture.review']),
      ('records-manager', 'Records manager', 'Retention, legal holds and disposition.',
       ARRAY['records.manage','records.legal_hold','records.dispose_approve']),
      ('auditor', 'Auditor', 'Reads and exports the audit log.', ARRAY['audit.read','audit.export','ingest.read'])
    ) AS s(key, name, description, permissions)
  ON CONFLICT (tenant_id, key) DO UPDATE SET permissions = excluded.permissions, system = true;
  SELECT id INTO admin_id FROM role WHERE tenant_id = t AND key = 'admin';
  RETURN admin_id;
END
$$;

-- Default ACL of a new tenant root (T2.01): everyone (= all authenticated users of the tenant) Viewer (3),
-- role admin Owner (8191). Creates the roles, the ACL "Root" and the root folder when missing. Idempotent.
-- Returns the root folder id.
CREATE FUNCTION app_seed_tenant_root(root_name text) RETURNS uuid
  LANGUAGE plpgsql
  AS $$
DECLARE
  t uuid := app_current_tenant();
  admin_id uuid := app_seed_tenant_iam();
  acl_id uuid;
  root_id uuid;
BEGIN
  SELECT id INTO root_id FROM folder WHERE tenant_id = t AND parent_id IS NULL;
  IF root_id IS NOT NULL THEN RETURN root_id; END IF;
  acl_id := gen_random_uuid();
  root_id := gen_random_uuid();
  INSERT INTO acl (tenant_id, id, name) VALUES (t, acl_id, 'Root');
  INSERT INTO acl_entry (tenant_id, id, acl_id, principal_type, principal_id, allow_mask) VALUES
    (t, gen_random_uuid(), acl_id, 'everyone', NULL, 3),
    (t, gen_random_uuid(), acl_id, 'role', admin_id, 8191);
  INSERT INTO folder (tenant_id, id, parent_id, name, path, acl_id, acl_inherited)
    VALUES (t, root_id, NULL, root_name, replace(root_id::text, '-', '')::ltree, acl_id, false);
  RETURN root_id;
END
$$;
GRANT EXECUTE ON FUNCTION app_seed_tenant_iam() TO dms_api, dms_worker;
GRANT EXECUTE ON FUNCTION app_seed_tenant_root(text) TO dms_api, dms_worker;

-- A root never inherits.
UPDATE folder SET acl_inherited = false WHERE parent_id IS NULL;

-- Upgrade tenants provisioned before Phase 2: system roles, and the Phase 1 permissive root ACL
-- ("everyone: Owner" as the only entry) becomes "everyone: Viewer, admin: Owner". Hand-edited ACLs are left alone.
DO $$
DECLARE
  t record;
  admin_id uuid;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    admin_id := app_seed_tenant_iam();
    UPDATE acl_entry e SET allow_mask = 3
      FROM folder f
     WHERE f.tenant_id = t.id AND f.parent_id IS NULL AND e.tenant_id = t.id AND e.acl_id = f.acl_id
       AND e.principal_type = 'everyone' AND e.allow_mask = 8191
       AND (SELECT count(*) FROM acl_entry x WHERE x.tenant_id = t.id AND x.acl_id = f.acl_id) = 1;
    IF FOUND THEN
      INSERT INTO acl_entry (tenant_id, id, acl_id, principal_type, principal_id, allow_mask)
      SELECT t.id, gen_random_uuid(), f.acl_id, 'role', admin_id, 8191 FROM folder f WHERE f.tenant_id = t.id AND f.parent_id IS NULL;
    END IF;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
