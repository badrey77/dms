-- 0014 Move, trash and restore (T2.06, CONC §3, D-22) and break-glass grants (T2.03, D-16).

-- Documents are trashed through the lifecycle (status 'trashed', previous_status kept for restore).
ALTER TABLE document ADD COLUMN trashed_at timestamptz;
ALTER TABLE document ADD COLUMN trashed_by uuid;
ALTER TABLE document ADD CONSTRAINT document_trashed_by_fk FOREIGN KEY (tenant_id, trashed_by) REFERENCES "user" (tenant_id, id);
CREATE INDEX document_trash_idx ON document (tenant_id, trashed_by, trashed_at DESC, id) WHERE status = 'trashed';

-- Folders are trashed with deleted_at (empty folders only in Phase 2).
ALTER TABLE folder ADD COLUMN deleted_by uuid;
ALTER TABLE folder ADD CONSTRAINT folder_deleted_by_fk FOREIGN KEY (tenant_id, deleted_by) REFERENCES "user" (tenant_id, id);
CREATE INDEX folder_trash_idx ON folder (tenant_id, deleted_by, deleted_at DESC) WHERE deleted_at IS NOT NULL;
CREATE INDEX folder_acl_inherited_idx ON folder (tenant_id, acl_id) WHERE acl_inherited;
CREATE INDEX document_acl_inherited_idx ON document (tenant_id, folder_id) WHERE acl_inherited;

-- Break-glass (D-16): a holder of acl.break_glass reads one document without an ACL entry, for a limited
-- time, with a reason. Insert-only for the app roles; every grant is a high-severity audit event.
CREATE TABLE break_glass_grant (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  user_id     uuid NOT NULL,
  document_id uuid NOT NULL,
  reason      text NOT NULL CHECK (length(reason) BETWEEN 10 AND 2000),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  CHECK (expires_at > granted_at)
);
CREATE INDEX break_glass_grant_lookup_idx ON break_glass_grant (tenant_id, user_id, document_id, expires_at DESC);
SELECT create_tenant_table_policy('break_glass_grant');
REVOKE UPDATE, DELETE ON break_glass_grant FROM dms_api, dms_worker;
