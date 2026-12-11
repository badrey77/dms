-- 0017 Phase 3 "Better reading" (CORE): restore a version as new (T3.01), recent documents (T3.02) and user
-- preferences (T3.03). D-32/D-33: every table is tenant-owned with forced RLS and composite FKs.

-- T3.01: a version created by "restore as new" points at the same blob as the version it copies.
ALTER TABLE document_version ADD COLUMN restored_from_version_no integer CHECK (restored_from_version_no > 0);
ALTER TABLE document_version ADD CONSTRAINT document_version_restore_ck
  CHECK ((source = 'restore') = (restored_from_version_no IS NOT NULL));

-- T3.02: the documents a user viewed last (Home "Recently viewed"). One row per user and document, touched by
-- content reads (throttled per API instance); pruned to the newest rows per user by the API.
CREATE TABLE recent_document (
  tenant_id       uuid NOT NULL REFERENCES tenant (id),
  id              uuid NOT NULL,
  user_id         uuid NOT NULL,
  document_id     uuid NOT NULL,
  last_version_no integer,
  viewed_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, document_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX recent_document_user_idx ON recent_document (tenant_id, user_id, viewed_at DESC, id DESC);
CREATE INDEX recent_document_document_idx ON recent_document (tenant_id, document_id);
SELECT create_tenant_table_policy('recent_document');

-- T3.03: per-user preferences. `prefs` holds only what the user changed; defaults live in @dms/contracts.
CREATE TABLE user_preference (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  user_id     uuid NOT NULL,
  prefs       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(prefs) = 'object'),
  row_version integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES "user" (tenant_id, id) ON DELETE CASCADE
);
CREATE TRIGGER user_preference_updated_at BEFORE UPDATE ON user_preference FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('user_preference');
