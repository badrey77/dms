-- 0031 Bulk import, capture sources, maintenance runs, volume capacity (PIPE, Phase 10).

-- ---- T10.20 bulk batches: one ingest_job per manifest row ------------------------------------------------------
ALTER TABLE ingest_batch
  ADD COLUMN name        text,
  ADD COLUMN source_kind text NOT NULL DEFAULT 'zip' CHECK (source_kind IN ('zip', 's3_prefix')),
  ADD COLUMN total       integer NOT NULL DEFAULT 0 CHECK (total >= 0),
  ADD COLUMN idempotency_key text,
  ADD COLUMN request_hash    text;
CREATE UNIQUE INDEX ingest_batch_idempotency_uq ON ingest_batch (tenant_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- One row per CSV data line. `line_no` is the line of the CSV file (the header is line 1), the number users see in errors.
CREATE TABLE ingest_batch_row (
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  id           uuid NOT NULL,
  batch_id     uuid NOT NULL,
  line_no      integer NOT NULL CHECK (line_no >= 2),
  file_path    text NOT NULL,
  folder_path  text NOT NULL,
  template_key text,
  "values"     jsonb NOT NULL DEFAULT '{}'::jsonb,
  job_id       uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, batch_id, line_no),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES ingest_batch (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, job_id) REFERENCES ingest_job (tenant_id, id)
);
CREATE INDEX ingest_batch_row_job_idx ON ingest_batch_row (tenant_id, job_id);
SELECT create_tenant_table_policy('ingest_batch_row');
CREATE INDEX ingest_job_batch_idx ON ingest_job (tenant_id, batch_id, status) WHERE batch_id IS NOT NULL;
CREATE INDEX ingest_batch_created_idx ON ingest_batch (tenant_id, created_at DESC, id DESC);

-- ---- T10.21/22/23 capture sources (watched folders, mailboxes) --------------------------------------------------
CREATE TABLE capture_source (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  kind             text NOT NULL CHECK (kind IN ('s3_prefix', 'directory', 'imap', 'graph')),
  -- Kind specific settings without secrets (path, prefix, host, port, folder, ...).
  config           jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- `enc:...` sealed secret (IMAP password, Graph client secret); never returned by the API.
  secret_ref       text,
  target_folder_id uuid NOT NULL,
  -- Documents are created as this user (rights are checked on the target folder at every poll).
  run_as_user_id   uuid NOT NULL,
  enabled          boolean NOT NULL DEFAULT true,
  poll_seconds     integer NOT NULL DEFAULT 10 CHECK (poll_seconds BETWEEN 5 AND 86400),
  last_poll_at     timestamptz,
  last_status      text CHECK (last_status IN ('ok', 'error')),
  last_error       text,
  counts           jsonb NOT NULL DEFAULT '{"ingested":0,"skipped":0,"failed":0}'::jsonb,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, target_folder_id) REFERENCES folder (tenant_id, id),
  FOREIGN KEY (tenant_id, run_as_user_id) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE TRIGGER capture_source_updated_at BEFORE UPDATE ON capture_source FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('capture_source');

-- What a source already took in (file key + size + mtime, or `msg:<Message-ID>`), so nothing is ingested twice.
CREATE TABLE capture_seen (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  source_id  uuid NOT NULL,
  item_key   text NOT NULL,
  job_id     uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, source_id, item_key),
  FOREIGN KEY (tenant_id, source_id) REFERENCES capture_source (tenant_id, id) ON DELETE CASCADE
);
SELECT create_tenant_table_policy('capture_seen');

-- ---- T10.22 e-mail families: an attachment job waits for (or finds) its e-mail's document ----------------------
-- `ingest_job.options` carries `{link: {jobId, type}}`; the register stage creates the document_link when both documents exist.
CREATE INDEX ingest_job_link_idx ON ingest_job ((options -> 'link' ->> 'jobId')) WHERE options ? 'link';

-- ---- T10.25 GC and scrub runs ------------------------------------------------------------------------------------
CREATE TABLE maintenance_run (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('gc', 'scrub')),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'error')),
  stats       jsonb NOT NULL DEFAULT '{}'::jsonb,
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX maintenance_run_kind_idx ON maintenance_run (tenant_id, kind, started_at DESC);
SELECT create_tenant_table_policy('maintenance_run');

-- ---- T10.24 volume capacity (platform table) ---------------------------------------------------------------------
ALTER TABLE volume ADD COLUMN capacity_bytes bigint CHECK (capacity_bytes IS NULL OR capacity_bytes > 0);
-- Platform stats read every tenant's blobs: dms_platform is BYPASSRLS, it only needs SELECT (granted by 0025 for tenant_volume;
-- file_blob and tenant are readable by it through the platform grants). Sizes are summed per volume and tenant.
GRANT SELECT ON file_blob TO dms_platform;
GRANT SELECT ON maintenance_run TO dms_platform;
