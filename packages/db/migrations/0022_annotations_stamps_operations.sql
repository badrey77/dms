-- 0022 Phase 6 "Annotations" (CORE): annotations on a document version (T6.01, D-18, D-19), the stamp catalogue
-- (T6.02) and bulk operations (T6.03). Every table is tenant-owned with forced RLS and composite FKs (D-32/D-33).

-- ---- T6.02 stamps ----

CREATE TABLE stamp (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  label       text NOT NULL CHECK (length(label) BETWEEN 1 AND 40 AND label = btrim(label)),
  color       text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  sort_order  integer NOT NULL DEFAULT 0,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX stamp_label_uq ON stamp (tenant_id, lower(label));
CREATE TRIGGER stamp_updated_at BEFORE UPDATE ON stamp FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('stamp');

-- Default stamps of the current tenant (app.tenant_id), idempotent (existing labels are left alone).
CREATE FUNCTION app_seed_tenant_stamps() RETURNS integer
  LANGUAGE plpgsql
  AS $$
DECLARE
  t uuid := app_current_tenant();
  n integer;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'app_seed_tenant_stamps: app.tenant_id is not set'; END IF;
  INSERT INTO stamp (tenant_id, id, label, color, sort_order)
  SELECT t, gen_random_uuid(), s.label, s.color, s.sort_order
    FROM (VALUES ('APPROVED', '#1f8a4c', 10), ('REJECTED', '#c0392b', 20), ('PAID', '#2563eb', 30), ('CONFIDENTIAL', '#b45309', 40))
         AS s(label, color, sort_order)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
GRANT EXECUTE ON FUNCTION app_seed_tenant_stamps() TO dms_api, dms_worker;

-- ---- T6.01 annotations ----

CREATE TABLE annotation (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  document_id uuid NOT NULL,
  -- D-19: anchored on (version, page), never on page_id; not carried over between versions.
  version_id  uuid NOT NULL,
  -- Copy of document_version.version_no (immutable): lists and audit need it without reading the repository tables.
  version_no  integer NOT NULL CHECK (version_no >= 1),
  page_no     integer NOT NULL CHECK (page_no >= 1),
  type        text NOT NULL CHECK (type IN ('highlight', 'note', 'stamp', 'rectangle', 'redaction')),
  -- D-18: redaction marks are 'pending' until burn-in (Phase 11) makes them 'applied' (then immutable).
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'applied')),
  -- {page, x, y, w, h} normalized 0-1 in unrotated page space; highlights may add rects[].
  geometry    jsonb NOT NULL CHECK (jsonb_typeof(geometry) = 'object'),
  -- note: {text}; stamp: {stampId, label, color}; highlight: {text?}; redaction: {reasonCode, comment?}.
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
  color       text CHECK (color ~ '^#[0-9a-f]{6}$'),
  author_id   uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  row_version integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id),
  FOREIGN KEY (tenant_id, author_id) REFERENCES "user" (tenant_id, id)
);
-- The list query: one version, in reading order (page, then creation).
CREATE INDEX annotation_version_idx ON annotation (tenant_id, version_id, page_no, created_at, id);
CREATE INDEX annotation_document_idx ON annotation (tenant_id, document_id);
CREATE TRIGGER annotation_updated_at BEFORE UPDATE ON annotation FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('annotation');

-- ---- T6.03 bulk operations ----

CREATE TABLE operation (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  requester_id     uuid NOT NULL,
  type             text NOT NULL CHECK (type IN ('move', 'trash')),
  target_folder_id uuid,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'partial', 'failed')),
  total            integer NOT NULL CHECK (total >= 1),
  done_count       integer NOT NULL DEFAULT 0,
  failed_count     integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, requester_id) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, target_folder_id) REFERENCES folder (tenant_id, id)
);
CREATE INDEX operation_requester_idx ON operation (tenant_id, requester_id, created_at DESC);
CREATE TRIGGER operation_updated_at BEFORE UPDATE ON operation FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('operation');

CREATE TABLE operation_item (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  operation_id  uuid NOT NULL,
  ordinal       integer NOT NULL CHECK (ordinal >= 0),
  -- No FK: the id is what the caller sent (it may be hidden from them); the result tells what happened.
  document_id   uuid NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  error_code    text,
  error_message text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, operation_id, ordinal),
  FOREIGN KEY (tenant_id, operation_id) REFERENCES operation (tenant_id, id) ON DELETE CASCADE
);
SELECT create_tenant_table_policy('operation_item');

-- ---- permission admin.stamps (T6.02): the admin system role gets it; existing tenants are upgraded and get the default stamps ----

CREATE OR REPLACE FUNCTION app_seed_tenant_iam() RETURNS uuid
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
             'admin.stamps','capture.review','audit.read','acl.break_glass','ingest.read','ingest.admin']),
      ('indexer', 'Indexer', 'Reviews and indexes captured documents.', ARRAY['capture.review']),
      ('records-manager', 'Records manager', 'Retention, legal holds and disposition.',
       ARRAY['records.manage','records.legal_hold','records.dispose_approve']),
      ('auditor', 'Auditor', 'Reads and exports the audit log.', ARRAY['audit.read','audit.export','ingest.read'])
    ) AS s(key, name, description, permissions)
  ON CONFLICT (tenant_id, key) DO UPDATE SET permissions = excluded.permissions, system = true;
  SELECT id INTO admin_id FROM role WHERE tenant_id = t AND key = 'admin';
  -- Every tenant seeding path (provisioning, test tenants, upgrades) goes through here: default stamps (T6.02).
  PERFORM app_seed_tenant_stamps();
  RETURN admin_id;
END
$$;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenant LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    PERFORM app_seed_tenant_iam();
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
