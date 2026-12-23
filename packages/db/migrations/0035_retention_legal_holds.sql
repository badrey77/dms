-- 0035 Records management: retention schedules, the retention clock, records and legal holds (T14.01-T14.04, D-25).

-- A retention schedule (code like "INV-7Y"). `period` is an ISO 8601 duration limited to years, months and days (P7Y, P1Y6M).
-- `trigger_event`: when the clock starts. `event` is a stub (the clock waits until an event date is recorded).
CREATE TABLE retention_schedule (
  tenant_id         uuid NOT NULL REFERENCES tenant (id),
  id                uuid NOT NULL,
  code              text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$'),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description       text CHECK (length(description) <= 2000),
  trigger_event     text NOT NULL CHECK (trigger_event IN ('created', 'filed', 'declared', 'event')),
  period            text NOT NULL CHECK (period ~ '^P(\d{1,3}Y)?(\d{1,4}M)?(\d{1,5}D)?$' AND period <> 'P'),
  action            text NOT NULL CHECK (action IN ('destroy', 'review', 'transfer')),
  approval_required boolean NOT NULL DEFAULT true,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  row_version       integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX retention_schedule_code_uq ON retention_schedule (tenant_id, lower(code));
CREATE TRIGGER retention_schedule_updated_at BEFORE UPDATE ON retention_schedule FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('retention_schedule');

-- Assignment of a schedule to a folder (inherited by the subtree) or to one document. One schedule per target.
-- Templates use template.default_retention_schedule_id (D-25). Targets are polymorphic, so no FK on target_id.
CREATE TABLE retention_assignment (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  schedule_id uuid NOT NULL,
  target_type text NOT NULL CHECK (target_type IN ('folder', 'document')),
  target_id   uuid NOT NULL,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, target_type, target_id),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES retention_schedule (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX retention_assignment_schedule_idx ON retention_assignment (tenant_id, schedule_id);
SELECT create_tenant_table_policy('retention_assignment');

ALTER TABLE template ADD COLUMN default_retention_schedule_id uuid;
ALTER TABLE template ADD CONSTRAINT template_retention_schedule_fk
  FOREIGN KEY (tenant_id, default_retention_schedule_id) REFERENCES retention_schedule (tenant_id, id);

-- The retention clock of a document and what it came from. `retention_start_at` / `disposition_due_at` are null while no
-- schedule applies or the trigger has not happened yet. `filed_at` is stamped by the lifecycle service on `filed`.
ALTER TABLE document
  ADD COLUMN filed_at timestamptz,
  ADD COLUMN declared_at timestamptz,
  ADD COLUMN declared_by uuid,
  ADD COLUMN retention_schedule_id uuid,
  ADD COLUMN retention_source text CHECK (retention_source IN ('document', 'folder', 'template')),
  ADD COLUMN retention_source_id uuid,
  ADD COLUMN retention_start_at timestamptz,
  ADD COLUMN disposition_due_at timestamptz,
  ADD COLUMN retention_computed_at timestamptz;
ALTER TABLE document ADD CONSTRAINT document_retention_schedule_fk
  FOREIGN KEY (tenant_id, retention_schedule_id) REFERENCES retention_schedule (tenant_id, id);
ALTER TABLE document ADD CONSTRAINT document_declared_by_fk
  FOREIGN KEY (tenant_id, declared_by) REFERENCES "user" (tenant_id, id);
CREATE INDEX document_retention_due_idx ON document (tenant_id, disposition_due_at) WHERE disposition_due_at IS NOT NULL;
CREATE INDEX document_retention_schedule_idx ON document (tenant_id, retention_schedule_id) WHERE retention_schedule_id IS NOT NULL;

-- Existing documents that were filed before this migration: approximate the filing time with their last update.
ALTER TABLE document DISABLE TRIGGER document_updated_at;
UPDATE document SET filed_at = updated_at WHERE status IN ('filed', 'in_workflow', 'active', 'retained', 'disposition_pending', 'disposed');
UPDATE document SET declared_at = updated_at WHERE is_record OR status = 'retained';
ALTER TABLE document ENABLE TRIGGER document_updated_at;

-- Legal holds (D-25, CONC 2.7). `scope` = {"folders": [{"id","recursive"}], "searches": [{"id"}], "documents": [uuid]}.
-- `document.legal_hold` is the derived flag (any active hold item), kept by the records service.
CREATE TABLE legal_hold (
  tenant_id      uuid NOT NULL REFERENCES tenant (id),
  id             uuid NOT NULL,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description    text CHECK (length(description) <= 4000),
  scope          jsonb NOT NULL,
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released')),
  created_by     uuid,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  released_at    timestamptz,
  released_by    uuid,
  release_reason text,
  reconciled_at  timestamptz,
  row_version    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, released_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX legal_hold_active_name_uq ON legal_hold (tenant_id, lower(name)) WHERE status = 'active';
CREATE INDEX legal_hold_status_idx ON legal_hold (tenant_id, status, created_at DESC);
CREATE TRIGGER legal_hold_updated_at BEFORE UPDATE ON legal_hold FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('legal_hold');

-- The documents a hold covers, materialised by the reconcile job and by the consumer of document events.
-- Items stay after a release (history); only items of an active hold make a document held.
CREATE TABLE legal_hold_item (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  hold_id     uuid NOT NULL,
  document_id uuid NOT NULL,
  source      text NOT NULL CHECK (source IN ('folder', 'search', 'document')),
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, hold_id, document_id),
  FOREIGN KEY (tenant_id, hold_id) REFERENCES legal_hold (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id)
);
CREATE INDEX legal_hold_item_document_idx ON legal_hold_item (tenant_id, document_id);
CREATE INDEX legal_hold_item_hold_idx ON legal_hold_item (tenant_id, hold_id, added_at, document_id);
SELECT create_tenant_table_policy('legal_hold_item');

-- A retention recompute or a hold flag refresh is bookkeeping, not an edit: it must not move `updated_at` of the document
-- (lists sort and show it). Everything else still touches it.
CREATE FUNCTION document_set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['updated_at', 'legal_hold', 'retention_schedule_id', 'retention_source', 'retention_source_id', 'retention_start_at', 'disposition_due_at', 'retention_computed_at'])
     = (to_jsonb(OLD) - ARRAY['updated_at', 'legal_hold', 'retention_schedule_id', 'retention_source', 'retention_source_id', 'retention_start_at', 'disposition_due_at', 'retention_computed_at']) THEN
    NEW.updated_at := OLD.updated_at;
  ELSE
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER document_updated_at ON document;
CREATE TRIGGER document_updated_at BEFORE UPDATE ON document FOR EACH ROW EXECUTE FUNCTION document_set_updated_at();
