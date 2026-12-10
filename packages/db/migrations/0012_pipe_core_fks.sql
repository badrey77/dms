-- 0012 Composite FKs between PIPE content/capture tables and CORE repository tables (D-33 coverage).
-- CORE's 0005-0009 create document / document_version before this runs on an integrated branch. On the PIPE
-- branch alone those tables do not exist yet, so each constraint is added only when its target exists.
-- (Agreed in docs/planning/phase1-interfaces.md: PIPE adds document_version -> file_blob.)
DO $$
BEGIN
  IF to_regclass('public.document_version') IS NOT NULL THEN
    ALTER TABLE page ADD CONSTRAINT page_version_fk
      FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id);
    ALTER TABLE rendition ADD CONSTRAINT rendition_version_fk
      FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id);
    ALTER TABLE ingest_job ADD CONSTRAINT ingest_job_version_fk
      FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id);
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.document_version'::regclass
                AND attname = 'original_blob_sha256' AND NOT attisdropped) THEN
      ALTER TABLE document_version ADD CONSTRAINT document_version_blob_fk
        FOREIGN KEY (tenant_id, original_blob_sha256) REFERENCES file_blob (tenant_id, sha256);
    END IF;
  END IF;
  IF to_regclass('public.document') IS NOT NULL THEN
    ALTER TABLE ingest_job ADD CONSTRAINT ingest_job_document_fk
      FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id);
    ALTER TABLE ingest_job ADD CONSTRAINT ingest_job_target_document_fk
      FOREIGN KEY (tenant_id, target_document_id) REFERENCES document (tenant_id, id);
  END IF;
END
$$;
