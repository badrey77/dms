-- 0010 Content context (PIPE, T1.20): volumes, blobs, uploads, pages, renditions (D-14, D-15, D-36).
-- Numbering: CORE uses 0005-0009, PIPE starts at 0010 (docs/planning/phase1-interfaces.md).

-- ---------------------------------------------------------------------------------------------
-- volume: PLATFORM table (no tenant_id, no RLS; D-36). Buckets are infrastructure. The tenant roles
-- never get privileges on it (RLS coverage test); they read the non-secret columns through the
-- `volume_info` view below. Writes go through core/tenancy (dms_platform) and the platform console.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE volume (
  id          uuid PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  kind        text NOT NULL DEFAULT 's3' CHECK (kind = 's3'),
  role        text NOT NULL CHECK (role IN ('primary', 'staging', 'derived', 'quarantine', 'archive')),
  bucket      text NOT NULL CHECK (bucket ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'),
  -- Optional key prefix inside the bucket, no leading/trailing slash ('' = none).
  prefix      text NOT NULL DEFAULT '' CHECK (prefix = '' OR prefix ~ '^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$'),
  -- The volume used for a role when the tenant has no tenant_volume mapping for it.
  is_default  boolean NOT NULL DEFAULT false,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'read_only', 'draining', 'retired')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX volume_default_role_uq ON volume (role) WHERE is_default;
REVOKE ALL ON volume FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON volume TO dms_platform;

-- Seeded defaults: the buckets created by infra/minio/bootstrap.sh (T0.20). Fixed ids so seeds and tests agree.
INSERT INTO volume (id, name, role, bucket, is_default) VALUES
  ('00000000-0000-7000-8000-00000000f001', 'staging',    'staging',    'dms-staging',    true),
  ('00000000-0000-7000-8000-00000000f002', 'primary',    'primary',    'dms-primary',    true),
  ('00000000-0000-7000-8000-00000000f003', 'derived',    'derived',    'dms-derived',    true),
  ('00000000-0000-7000-8000-00000000f004', 'quarantine', 'quarantine', 'dms-quarantine', true);

-- tenant_volume: per-tenant role -> volume mapping (D-36). Optional: no row = the default volume.
CREATE TABLE tenant_volume (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  role       text NOT NULL CHECK (role IN ('primary', 'derived', 'quarantine', 'archive')),
  volume_id  uuid NOT NULL REFERENCES volume (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, role)
);
SELECT create_tenant_table_policy('tenant_volume');

-- Non-secret volume columns for the tenant roles. Runs with the view owner's privileges (dms_owner, which is
-- neither superuser nor BYPASSRLS). Empty unless a tenant is set (fail closed like RLS).
CREATE VIEW volume_info WITH (security_barrier) AS
  SELECT v.id, v.name, v.role, v.bucket, v.prefix, v.is_default, v.status
    FROM volume v
   WHERE app_current_tenant() IS NOT NULL AND v.status <> 'retired';
GRANT SELECT ON volume_info TO dms_api, dms_worker;

-- The current tenant's upload limit (D-38: quota checks at POST /uploads and in scan). Read-only window on the
-- platform table tenant_quota, restricted to the tenant of the transaction.
CREATE VIEW tenant_upload_limits WITH (security_barrier) AS
  SELECT q.max_file_bytes, q.files_per_batch
    FROM tenant_quota q
   WHERE q.tenant_id = app_current_tenant();
GRANT SELECT ON tenant_upload_limits TO dms_api, dms_worker;

-- Rejects UPDATE of the listed identity columns (immutable rows, D-15).
CREATE FUNCTION reject_immutable_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  col text;
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
BEGIN
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF o -> col IS DISTINCT FROM n -> col THEN
      RAISE EXCEPTION '%.% is immutable', TG_TABLE_NAME, col USING ERRCODE = 'integrity_constraint_violation';
    END IF;
  END LOOP;
  RETURN NEW;
END
$$;

CREATE FUNCTION reject_update() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = 'integrity_constraint_violation';
END
$$;

-- ---------------------------------------------------------------------------------------------
-- file_blob: content-addressed bytes, deduplicated per tenant (D-14, D-36). Key on the volume:
-- `[<prefix>/]tenants/<tenant_id>/sha256/ab/cd/<sha256>`. Infected files never get a row (quarantined).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE file_blob (
  tenant_id           uuid NOT NULL REFERENCES tenant (id),
  sha256              text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  -- Surrogate id: every tenant table has unique (tenant_id, id) (D-33 coverage).
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  volume_id           uuid NOT NULL REFERENCES volume (id),
  storage_key         text NOT NULL,
  size_bytes          bigint NOT NULL CHECK (size_bytes >= 0),
  mime                text NOT NULL,
  -- `clean` for scanned originals; `not_scanned` for renditions we produced ourselves.
  scan_status         text NOT NULL CHECK (scan_status IN ('clean', 'not_scanned')),
  -- ClamAV engine/signature DB version of the verdict (`scan` is skipped for the same version).
  scan_engine_version text,
  scanned_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, sha256),
  UNIQUE (tenant_id, id),
  CHECK (storage_key LIKE ('%tenants/' || tenant_id::text || '/%'))
);
CREATE TRIGGER file_blob_immutable BEFORE UPDATE ON file_blob
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('tenant_id', 'sha256', 'id', 'volume_id', 'storage_key', 'size_bytes', 'mime', 'created_at');
SELECT create_tenant_table_policy('file_blob');

-- ---------------------------------------------------------------------------------------------
-- upload: a staging object the client PUTs through presigned URLs (D-13). Only its creator may use it.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE upload (
  tenant_id           uuid NOT NULL REFERENCES tenant (id),
  id                  uuid NOT NULL,
  created_by          uuid NOT NULL,
  -- Idempotency-Key of POST /uploads (per user) and the hash of the request it was first used with.
  idempotency_key     text,
  request_hash        text,
  filename            text NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  size_bytes          bigint NOT NULL CHECK (size_bytes > 0),
  content_type        text NOT NULL,
  client_sha256       text CHECK (client_sha256 ~ '^[0-9a-f]{64}$'),
  status              text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploaded', 'consumed', 'expired')),
  kind                text NOT NULL CHECK (kind IN ('single', 'multipart', 'direct')),
  multipart_upload_id text,
  part_size           integer,
  staging_volume_id   uuid NOT NULL REFERENCES volume (id),
  staging_key         text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  uploaded_at         timestamptz,
  consumed_at         timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id),
  CHECK ((kind = 'multipart') = (multipart_upload_id IS NOT NULL)),
  CHECK (staging_key LIKE ('%tenants/' || tenant_id::text || '/uploads/' || id::text))
);
CREATE UNIQUE INDEX upload_idempotency_uq ON upload (tenant_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX upload_expiry_idx ON upload (tenant_id, expires_at) WHERE status IN ('pending', 'uploaded');
CREATE TRIGGER upload_updated_at BEFORE UPDATE ON upload FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER upload_immutable BEFORE UPDATE ON upload
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('tenant_id', 'id', 'created_by', 'filename', 'size_bytes', 'staging_volume_id', 'staging_key', 'created_at');
SELECT create_tenant_table_policy('upload');

-- ---------------------------------------------------------------------------------------------
-- page: one row per page of a document version (written from `normalize` on, D-04). The FK to
-- document_version (CORE) is added by 0012 once that table exists.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE page (
  tenant_id         uuid NOT NULL REFERENCES tenant (id),
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  version_id        uuid NOT NULL,
  page_no           integer NOT NULL CHECK (page_no >= 1),
  -- Page box in PDF points (1/72 in); images use their pixel size at 72 dpi.
  width_pt          real NOT NULL CHECK (width_pt > 0),
  height_pt         real NOT NULL CHECK (height_pt > 0),
  -- Convenience pointers (D-15): the `view` page image and (Phase 3) the text of the page.
  image_blob_sha256 text,
  text_blob_sha256  text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, version_id, page_no),
  FOREIGN KEY (tenant_id, image_blob_sha256) REFERENCES file_blob (tenant_id, sha256),
  FOREIGN KEY (tenant_id, text_blob_sha256) REFERENCES file_blob (tenant_id, sha256)
);
CREATE TRIGGER page_immutable BEFORE UPDATE ON page
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('tenant_id', 'id', 'version_id', 'page_no', 'width_pt', 'height_pt', 'created_at');
SELECT create_tenant_table_policy('page');

-- ---------------------------------------------------------------------------------------------
-- rendition (D-15): a row exists only once its blob exists; pending work is a job (no status column).
-- ---------------------------------------------------------------------------------------------
CREATE TABLE rendition (
  tenant_id           uuid NOT NULL REFERENCES tenant (id),
  id                  uuid NOT NULL,
  version_id          uuid NOT NULL,
  page_no             integer CHECK (page_no >= 1),
  kind                text NOT NULL CHECK (kind IN ('normalized_pdf', 'searchable_pdf', 'page_image', 'thumbnail', 'ocr_text',
                                                     'ocr_words', 'email_body_pdf', 'redacted_pdf', 'redacted_page_image', 'preview')),
  blob_sha256         text NOT NULL,
  -- Hash of the generation parameters (preset, dpi, format, engine major); part of the identity.
  params_hash         text NOT NULL,
  produced_by         text NOT NULL,
  produced_by_version text NOT NULL,
  content_type        text NOT NULL,
  size_bytes          bigint NOT NULL CHECK (size_bytes >= 0),
  width_px            integer,
  height_px           integer,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, blob_sha256) REFERENCES file_blob (tenant_id, sha256)
);
CREATE UNIQUE INDEX rendition_identity_uq ON rendition (tenant_id, version_id, kind, coalesce(page_no, 0), params_hash);
CREATE TRIGGER rendition_immutable BEFORE UPDATE ON rendition FOR EACH ROW EXECUTE FUNCTION reject_update();
SELECT create_tenant_table_policy('rendition');
