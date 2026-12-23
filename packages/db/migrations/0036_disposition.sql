-- 0036 Disposition and audit explorer (T15.01-T15.03, D-25): disposition batches, their items and log, the metadata stub with its
-- certificate of destruction, the purge function, audit export jobs and the audit filter indexes.

-- A batch of documents proposed for disposal. `code` is the short code a person types to approve ("DB-7K3F9Q"). `source`: manual
-- (POST /dispositions) or sweep (the retention sweep proposed it). Approval is required unless every schedule in the batch says no.
CREATE TABLE disposition_batch (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  code          text NOT NULL CHECK (code ~ '^DB-[0-9A-Z]{6}$'),
  status        text NOT NULL DEFAULT 'pending_approval'
                CHECK (status IN ('pending_approval', 'approved', 'rejected', 'executing', 'done', 'partially_failed')),
  source        text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'sweep')),
  auto_approved boolean NOT NULL DEFAULT false,
  item_count    integer NOT NULL DEFAULT 0,
  requested_by  uuid,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  approved_by   uuid,
  approved_at   timestamptz,
  rejected_by   uuid,
  rejected_at   timestamptz,
  reject_reason text,
  started_at    timestamptz,
  finished_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  row_version   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, code),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, rejected_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX disposition_batch_list_idx ON disposition_batch (tenant_id, created_at DESC, id DESC);
CREATE INDEX disposition_batch_status_idx ON disposition_batch (tenant_id, status);
CREATE TRIGGER disposition_batch_updated_at BEFORE UPDATE ON disposition_batch FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('disposition_batch');

-- One document of a batch. `open` is true while the item can still be executed: at most one open item per document, so two
-- batches never carry the same document. `reason` explains a skipped (held, no longer due ...) or failed item.
CREATE TABLE disposition_item (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  batch_id      uuid NOT NULL,
  document_id   uuid NOT NULL,
  document_name text NOT NULL,
  folder_path   text,
  schedule_id   uuid,
  schedule_code text NOT NULL,
  action        text NOT NULL CHECK (action IN ('destroy', 'review', 'transfer')),
  due_at        timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'skipped', 'failed')),
  open          boolean NOT NULL DEFAULT true,
  reason        jsonb,
  executed_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, batch_id, document_id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES disposition_batch (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES retention_schedule (tenant_id, id)
);
CREATE UNIQUE INDEX disposition_item_open_uq ON disposition_item (tenant_id, document_id) WHERE open;
CREATE INDEX disposition_item_batch_idx ON disposition_item (tenant_id, batch_id, status, document_name, id);
SELECT create_tenant_table_policy('disposition_item');

-- The log of a batch: who, when, what (the audit trail has the same events; this one is the batch's own page).
CREATE TABLE disposition_event (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  batch_id    uuid NOT NULL,
  at          timestamptz NOT NULL DEFAULT now(),
  actor_id    uuid,
  kind        text NOT NULL,
  document_id uuid,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES disposition_batch (tenant_id, id)
);
CREATE INDEX disposition_event_batch_idx ON disposition_event (tenant_id, batch_id, at, id);
SELECT create_tenant_table_policy('disposition_event');

-- What survives a disposal: the metadata stub and the certificate of destruction (a PDF kept in the row, so no blob and no GC).
CREATE TABLE document_disposition (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  document_id      uuid NOT NULL,
  batch_id         uuid NOT NULL,
  batch_code       text NOT NULL,
  name             text NOT NULL,
  folder_path      text,
  template_name    text,
  schedule_id      uuid,
  schedule_code    text NOT NULL,
  schedule_name    text,
  action           text NOT NULL,
  was_record       boolean NOT NULL,
  disposed_at      timestamptz NOT NULL,
  approved_by      uuid,
  version_count    integer NOT NULL,
  page_count       integer NOT NULL,
  size_bytes       bigint NOT NULL,
  evidence         jsonb NOT NULL DEFAULT '[]'::jsonb,
  certificate_no   text NOT NULL,
  certificate_pdf  bytea NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id),
  UNIQUE (tenant_id, certificate_no),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES disposition_batch (tenant_id, id),
  FOREIGN KEY (tenant_id, approved_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX document_disposition_batch_idx ON document_disposition (tenant_id, batch_id);
SELECT create_tenant_table_policy('document_disposition');

-- Only the purge function may delete document_version rows (the guard of 0007 let `dms_records` through; the function runs as the
-- table owner). Callers cannot reach the owner role any other way.
CREATE OR REPLACE FUNCTION document_version_guard() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_user IN ('dms_records', 'dms_owner') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'document_version is immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.page_count IS NULL AND NEW.page_count IS NOT NULL
     AND (to_jsonb(NEW) - 'page_count') = (to_jsonb(OLD) - 'page_count') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'document_version is immutable' USING ERRCODE = 'insufficient_privilege';
END
$$;

-- Destroys the content of one document of an executing disposition batch: versions, pages, renditions, annotations, redaction runs,
-- metadata values, tags and links. The document row stays (the stub). Blobs are NOT deleted: dropping the rows is what frees them
-- for the garbage collector. Refuses unless the document is `disposition_pending` and carries an open item of an executing batch.
CREATE FUNCTION purge_document_content(p_document uuid) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_versions integer;
  v_pages integer;
  v_renditions integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM document WHERE id = p_document AND status = 'disposition_pending' AND deleted_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM disposition_item i JOIN disposition_batch b ON b.id = i.batch_id AND b.tenant_id = i.tenant_id
                     WHERE i.document_id = p_document AND i.open AND i.status = 'pending' AND b.status = 'executing') THEN
    RAISE EXCEPTION 'document % is not part of an executing disposition batch', p_document USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE document SET current_version_id = NULL WHERE id = p_document;
  DELETE FROM document_lock WHERE document_id = p_document;
  DELETE FROM annotation WHERE document_id = p_document;
  DELETE FROM redaction_run WHERE document_id = p_document;
  UPDATE ingest_job SET version_id = NULL WHERE document_id = p_document AND version_id IS NOT NULL;
  DELETE FROM rendition_claim WHERE version_id IN (SELECT id FROM document_version WHERE document_id = p_document);
  DELETE FROM rendition WHERE version_id IN (SELECT id FROM document_version WHERE document_id = p_document);
  GET DIAGNOSTICS v_renditions = ROW_COUNT;
  DELETE FROM page WHERE version_id IN (SELECT id FROM document_version WHERE document_id = p_document);
  GET DIAGNOSTICS v_pages = ROW_COUNT;
  DELETE FROM document_version WHERE document_id = p_document;
  GET DIAGNOSTICS v_versions = ROW_COUNT;
  DELETE FROM field_value WHERE document_id = p_document;
  DELETE FROM document_tag WHERE document_id = p_document;
  DELETE FROM document_link WHERE from_document_id = p_document OR to_document_id = p_document;
  DELETE FROM search_document WHERE id = p_document;
  RETURN jsonb_build_object('versions', v_versions, 'pages', v_pages, 'renditions', v_renditions);
END
$$;
REVOKE ALL ON FUNCTION purge_document_content(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION purge_document_content(uuid) TO dms_api, dms_worker;

-- Audit CSV export jobs (T15.03): the CSV is kept in the row for 24 h (capped at 200k rows by the job), then the row is pruned.
CREATE TABLE audit_export (
  tenant_id    uuid NOT NULL REFERENCES tenant (id),
  id           uuid NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  filters      jsonb NOT NULL DEFAULT '{}'::jsonb,
  requested_by uuid,
  row_count    integer,
  truncated    boolean NOT NULL DEFAULT false,
  content      bytea,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  expires_at   timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX audit_export_user_idx ON audit_export (tenant_id, requested_by, created_at DESC);
SELECT create_tenant_table_policy('audit_export');

-- Audit explorer filters: action and actor with the newest-first keyset order (occurred_at DESC, id DESC) of GET /audit.
CREATE INDEX audit_event_action_idx ON audit_event (tenant_id, action, occurred_at DESC, id DESC);
CREATE INDEX audit_event_actor_time_idx ON audit_event (tenant_id, actor_id, occurred_at DESC, id DESC) WHERE actor_id IS NOT NULL;
