-- 0028 Auto-filing and review (T9.01-T9.23): the review queue (D-20) and provenance of extracted values.

-- Extracted and reviewed values keep where on the page they were read: {page, x, y, w, h} in 0..1 page space (the OCR
-- word coordinate system). `source` gains 'review' (a person confirmed or corrected the value, confidence 1).
ALTER TABLE field_value ADD COLUMN bbox jsonb;
ALTER TABLE field_value DROP CONSTRAINT field_value_source_check;
ALTER TABLE field_value ADD CONSTRAINT field_value_source_check CHECK (source IN ('user', 'extraction', 'import', 'lookup', 'review'));

-- D-20: a PIPE-owned queue, separate from workflow tasks. One open item per job at a time; a submit resumes the job at
-- `validate`. `reasons` is machine readable ([{code, field?, confidence?, ...}]); `reason_codes` is its filterable shadow.
CREATE TABLE review_item (
  tenant_id     uuid NOT NULL REFERENCES tenant (id),
  id            uuid NOT NULL,
  job_id        uuid NOT NULL,
  document_id   uuid NOT NULL,
  version_id    uuid,
  -- The document's folder when the item was created (list filter; the document may move later).
  folder_id     uuid,
  -- The template classification proposed (null: nothing reached the threshold).
  template_id   uuid,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'resolved', 'rejected')),
  reasons       jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason_codes  text[] NOT NULL DEFAULT '{}',
  -- {classification, templateId, values: {fieldKey: {value, confidence, source, bbox}}}
  proposed      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- The reviewer's work in progress (PUT) and the final decision (submit / reject).
  draft         jsonb,
  decision      jsonb,
  claimed_by    uuid,
  claimed_at    timestamptz,
  lease_until   timestamptz,
  resolved_by   uuid,
  resolved_at   timestamptz,
  row_version   integer NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES ingest_job (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id),
  FOREIGN KEY (tenant_id, claimed_by) REFERENCES "user" (tenant_id, id),
  FOREIGN KEY (tenant_id, resolved_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX review_item_open_job_idx ON review_item (tenant_id, job_id) WHERE status IN ('open', 'claimed');
CREATE INDEX review_item_queue_idx ON review_item (tenant_id, created_at, id) WHERE status IN ('open', 'claimed');
CREATE INDEX review_item_doc_idx ON review_item (tenant_id, document_id);
CREATE TRIGGER review_item_updated_at BEFORE UPDATE ON review_item FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('review_item');
