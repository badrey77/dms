-- 0011 Capture context (PIPE, T1.22): ingest batches, jobs, items, stage runs (D-03, D-04, D-06).
-- One ingest_job per document (or new version). Stages write page/rendition rows directly (no ingest_page).

-- Bulk/CSV batches arrive in Phase 10; the table exists so ingest_job.batch_id has a target (table only).
CREATE TABLE ingest_batch (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  created_by uuid NOT NULL,
  source     text NOT NULL CHECK (source IN ('upload', 'checkin', 'scan', 'email', 'form', 'bulk', 'api', 'mobile')),
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'running', 'completed', 'failed', 'cancelled')),
  counts     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE TRIGGER ingest_batch_updated_at BEFORE UPDATE ON ingest_batch FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('ingest_batch');

CREATE TABLE ingest_job (
  tenant_id          uuid NOT NULL REFERENCES tenant (id),
  id                 uuid NOT NULL,
  batch_id           uuid,
  source             text NOT NULL CHECK (source IN ('upload', 'checkin', 'scan', 'email', 'form', 'bulk', 'api', 'mobile')),
  profile            text NOT NULL CHECK (profile IN ('minimal', 'full', 'new_version', 'eform')),
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'review', 'completed', 'failed', 'cancelled')),
  -- The stage the job is at (the next one to run, or the one running). Null once completed.
  stage              text CHECK (stage IN ('scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'extract', 'validate', 'file')),
  created_by         uuid NOT NULL,
  -- Idempotency-Key of POST /ingest (per user) and the hash of the request it was first used with.
  idempotency_key    text,
  request_hash       text,
  target_folder_id   uuid,
  -- Check-in target; FK to document (CORE) added by 0012.
  target_document_id uuid,
  duplicate_policy   text NOT NULL DEFAULT 'allow' CHECK (duplicate_policy IN ('allow', 'link', 'reject')),
  comment            text,
  -- Set by `register` (CoreIngestPort.registerFromIngest).
  document_id        uuid,
  version_id         uuid,
  version_no         integer,
  -- Stage attempts across the whole job (poison guard: at most 10, T1.23).
  attempts           integer NOT NULL DEFAULT 0,
  errors             jsonb NOT NULL DEFAULT '[]'::jsonb,
  result             jsonb,
  traceparent        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  completed_at       timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES ingest_batch (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, target_folder_id) REFERENCES folder (tenant_id, id),
  CHECK ((target_folder_id IS NULL) <> (target_document_id IS NULL)),
  CHECK (jsonb_typeof(errors) = 'array')
);
CREATE UNIQUE INDEX ingest_job_idempotency_uq ON ingest_job (tenant_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX ingest_job_submitter_idx ON ingest_job (tenant_id, created_by, created_at DESC, id DESC);
CREATE INDEX ingest_job_status_idx ON ingest_job (tenant_id, status, created_at DESC);
CREATE INDEX ingest_job_document_idx ON ingest_job (tenant_id, document_id) WHERE document_id IS NOT NULL;
CREATE TRIGGER ingest_job_updated_at BEFORE UPDATE ON ingest_job FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER ingest_job_immutable BEFORE UPDATE ON ingest_job
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('tenant_id', 'id', 'source', 'profile', 'created_by', 'idempotency_key',
                                                        'target_folder_id', 'target_document_id', 'created_at');
SELECT create_tenant_table_policy('ingest_job');

-- The files of a job. An upload is consumed by at most one job.
CREATE TABLE ingest_item (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  job_id     uuid NOT NULL,
  upload_id  uuid NOT NULL,
  role       text NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'attachment', 'email_body', 'form_data')),
  order_no   integer NOT NULL DEFAULT 0 CHECK (order_no >= 0),
  filename   text NOT NULL,
  -- Set by `scan` (sniffed type, server-side hash and size).
  sha256     text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  mime       text,
  size_bytes bigint,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, upload_id),
  UNIQUE (tenant_id, job_id, order_no),
  FOREIGN KEY (tenant_id, job_id) REFERENCES ingest_job (tenant_id, id),
  FOREIGN KEY (tenant_id, upload_id) REFERENCES upload (tenant_id, id),
  FOREIGN KEY (tenant_id, sha256) REFERENCES file_blob (tenant_id, sha256)
);
SELECT create_tenant_table_policy('ingest_item');

-- One row per stage attempt: the timeline of GET /ingest/{id}.
CREATE TABLE ingest_stage_run (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  job_id      uuid NOT NULL,
  stage       text NOT NULL CHECK (stage IN ('scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'extract', 'validate', 'file')),
  attempt     integer NOT NULL CHECK (attempt >= 1),
  status      text NOT NULL CHECK (status IN ('pending', 'running', 'done', 'skipped', 'failed')),
  output      jsonb,
  error       jsonb,
  started_at  timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, job_id, stage, attempt),
  FOREIGN KEY (tenant_id, job_id) REFERENCES ingest_job (tenant_id, id)
);
SELECT create_tenant_table_policy('ingest_stage_run');
