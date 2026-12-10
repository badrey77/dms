-- 0007 Repository: documents, versions, locks (T1.06; CONC §2.2, D-10, D-22, D-32).

CREATE TYPE doc_status AS ENUM (
  'captured', 'processing', 'review', 'filed', 'in_workflow', 'active',
  'retained', 'disposition_pending', 'disposed', 'failed', 'trashed'
);

CREATE TABLE document (
  tenant_id          uuid NOT NULL REFERENCES tenant (id),
  id                 uuid NOT NULL,
  folder_id          uuid NOT NULL,
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  -- status changes only through DocumentLifecycleService.transition (domain/lifecycle table).
  status             doc_status NOT NULL,
  previous_status    doc_status,                 -- for restore from trashed
  processing_stage   text,                       -- current pipeline stage, e.g. 'normalize'
  failure_reason     text,                       -- e.g. 'MALWARE', 'UNSUPPORTED_TYPE' when status = failed
  current_version_id uuid,                       -- null only between insert and v1 in the same tx
  acl_id             uuid NOT NULL,
  acl_inherited      boolean NOT NULL DEFAULT true,
  legal_hold         boolean NOT NULL DEFAULT false,
  is_record          boolean NOT NULL DEFAULT false,
  created_by         uuid,
  ingest_job_id      uuid,                       -- the ingest job that registered it (idempotency key)
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  row_version        integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, folder_id) REFERENCES folder (tenant_id, id),
  FOREIGN KEY (tenant_id, acl_id) REFERENCES acl (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX document_folder_idx ON document (tenant_id, folder_id, lower(name), id) WHERE deleted_at IS NULL;
CREATE INDEX document_acl_idx ON document (tenant_id, acl_id);
CREATE INDEX document_status_idx ON document (tenant_id, status);
CREATE UNIQUE INDEX document_ingest_job_uq ON document (tenant_id, ingest_job_id) WHERE ingest_job_id IS NOT NULL;
CREATE TRIGGER document_updated_at BEFORE UPDATE ON document FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('document');

-- Versions are immutable (originals are never overwritten). The original blob is file_blob (tenant_id, sha256)
-- owned by PIPE; its FK is added by PIPE's content migration (sha256 = 64 lowercase hex chars).
CREATE TABLE document_version (
  tenant_id            uuid NOT NULL REFERENCES tenant (id),
  id                   uuid NOT NULL,
  document_id          uuid NOT NULL,
  version_no           integer NOT NULL CHECK (version_no > 0),
  label                text,
  original_blob_sha256 text NOT NULL CHECK (original_blob_sha256 ~ '^[0-9a-f]{64}$'),
  mime                 text,
  size_bytes           bigint,
  original_filename    text,
  page_count           integer,
  comment              text,
  source               text NOT NULL CHECK (source IN ('ingest', 'checkin', 'restore')),
  ingest_job_id        uuid,
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id, version_no),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX document_version_ingest_job_uq ON document_version (tenant_id, ingest_job_id) WHERE ingest_job_id IS NOT NULL;
SELECT create_tenant_table_policy('document_version');

-- Immutability: UPDATE may only fill page_count once (normalize learns it after register); DELETE only for the
-- disposition purge role (Phase 15).
CREATE FUNCTION document_version_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user = 'dms_records' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'document_version is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.page_count IS NULL AND NEW.page_count IS NOT NULL
     AND (to_jsonb(NEW) - 'page_count') = (to_jsonb(OLD) - 'page_count') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'document_version is immutable' USING ERRCODE = 'insufficient_privilege';
END
$$;
CREATE TRIGGER document_version_immutable BEFORE UPDATE OR DELETE ON document_version
  FOR EACH ROW EXECUTE FUNCTION document_version_guard();

-- document → current version (cycle with document_version.document_id): deferred so both rows can be
-- inserted in one transaction.
ALTER TABLE document ADD CONSTRAINT document_current_version_fk
  FOREIGN KEY (tenant_id, current_version_id) REFERENCES document_version (tenant_id, id)
  DEFERRABLE INITIALLY DEFERRED;

-- Check-out locks (D-22): one row per locked document. Checkout = insert (conflict → 409 DOCUMENT_LOCKED);
-- expired rows are ignored by checks and replaced on the next checkout.
CREATE TABLE document_lock (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  document_id uuid NOT NULL,
  locked_by   uuid NOT NULL,
  locked_at   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  reason      text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, locked_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX document_lock_holder_idx ON document_lock (tenant_id, locked_by);
CREATE INDEX document_lock_expiry_idx ON document_lock (expires_at);
SELECT create_tenant_table_policy('document_lock');
