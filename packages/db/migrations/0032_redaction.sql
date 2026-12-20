-- 0032 Redaction burn-in (CORE + PIPE, Phase 11; D-18).

-- One row per "Apply redactions" request on a version. `revision` numbers them per version (Redacted r1, r2, ...); a later
-- revision burns every mark of the version again (earlier applied marks + the pending ones of that request), always from the
-- original, never from an earlier redacted copy.
CREATE TABLE redaction_run (
  tenant_id           uuid NOT NULL REFERENCES tenant (id),
  id                  uuid NOT NULL,
  document_id         uuid NOT NULL,
  version_id          uuid NOT NULL,
  version_no          integer NOT NULL CHECK (version_no >= 1),
  revision            integer NOT NULL CHECK (revision >= 1),
  status              text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'running', 'completed', 'failed')),
  reason              text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  requested_by        uuid NOT NULL,
  -- The pending marks this run applies (frozen: they cannot be edited or deleted while the run is open) and the boxes it burns
  -- (a snapshot of every mark of the version: [{markId, page, x, y, w, h}]).
  mark_ids            uuid[] NOT NULL,
  boxes               jsonb NOT NULL,
  redacted_pdf_sha256 text,
  page_count          integer,
  error_code          text,
  error_message       text,
  requested_at        timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  completed_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, version_id, revision),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX redaction_run_document_idx ON redaction_run (tenant_id, document_id, version_id, revision);
SELECT create_tenant_table_policy('redaction_run');

-- An applied mark is immutable (D-18): the database refuses to change it, whatever the service does.
CREATE FUNCTION annotation_applied_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'applied' THEN
    RAISE EXCEPTION 'an applied redaction mark cannot be changed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER annotation_applied_immutable BEFORE UPDATE ON annotation FOR EACH ROW EXECUTE FUNCTION annotation_applied_guard();

-- Search projection of redacted documents. The main columns (`tsv`, `search_page.text/tsv`) hold what a caller WITHOUT
-- VIEW_UNREDACTED may search: the text of the redacted copy (nothing of the content while the copy does not exist yet).
-- The original text lives in the `orig_*` columns, read only for callers who hold VIEW_UNREDACTED on the document.
ALTER TABLE search_document
  ADD COLUMN redacted boolean NOT NULL DEFAULT false,
  ADD COLUMN orig_tsv tsvector;
ALTER TABLE search_page
  ADD COLUMN orig_text text,
  ADD COLUMN orig_tsv  tsvector;
CREATE INDEX search_document_orig_tsv_idx ON search_document USING gin (orig_tsv) WHERE orig_tsv IS NOT NULL;
CREATE INDEX search_page_orig_tsv_idx ON search_page USING gin (orig_tsv) WHERE orig_tsv IS NOT NULL;
