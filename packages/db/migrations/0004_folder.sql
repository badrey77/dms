-- 0004 Repository: folders (CONC §2.2, D-22, D-32).
-- path = ltree of ancestor ids incl. self (uuid hex without dashes), so renames never touch descendants.

CREATE TABLE folder (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  parent_id     uuid,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  path          ltree NOT NULL,
  acl_id        uuid NOT NULL,
  acl_inherited boolean NOT NULL DEFAULT true,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  row_version   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, parent_id) REFERENCES folder (tenant_id, id),
  FOREIGN KEY (tenant_id, acl_id) REFERENCES acl (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id),
  CHECK ((parent_id IS NULL) = (nlevel(path) = 1))
);
-- One root per tenant; unique names per parent among live folders.
CREATE UNIQUE INDEX folder_root_uq ON folder (tenant_id) WHERE parent_id IS NULL;
CREATE UNIQUE INDEX folder_name_uq ON folder (tenant_id, parent_id, lower(name)) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
CREATE INDEX folder_parent_idx ON folder (tenant_id, parent_id, lower(name), id) WHERE deleted_at IS NULL;
CREATE INDEX folder_path_idx ON folder USING gist (path);
CREATE INDEX folder_acl_idx ON folder (tenant_id, acl_id);
CREATE TRIGGER folder_updated_at BEFORE UPDATE ON folder FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('folder');
