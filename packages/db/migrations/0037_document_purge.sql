-- 0037 Permanent deletion of trashed documents: the `documents.purge` permission (admin role), the tombstone columns, the
-- `purge` bulk operation, and the purge function of 0036 extended to the trash (and to the capture leftovers it missed).

-- What is left of a purged document is a hidden tombstone (`deleted_at` set, so it answers 404 everywhere). The row stays
-- because workflow, hold, disposition and break-glass history keeps foreign keys on it.
ALTER TABLE document ADD COLUMN purged_at timestamptz;
ALTER TABLE document ADD COLUMN purged_by uuid;
ALTER TABLE document ADD CONSTRAINT document_purged_by_fk FOREIGN KEY (tenant_id, purged_by) REFERENCES "user" (tenant_id, id);

-- "Empty trash" is a bulk operation; an empty trash gives an operation with no item.
ALTER TABLE operation DROP CONSTRAINT operation_type_check;
ALTER TABLE operation ADD CONSTRAINT operation_type_check CHECK (type IN ('move', 'trash', 'purge'));
ALTER TABLE operation DROP CONSTRAINT operation_total_check;
ALTER TABLE operation ADD CONSTRAINT operation_total_check CHECK (total >= 0);

-- A file name can carry content: the purge may overwrite it with 'purged'. Any other change stays refused.
DROP TRIGGER upload_immutable ON upload;
CREATE TRIGGER upload_immutable BEFORE UPDATE ON upload
  FOR EACH ROW EXECUTE FUNCTION reject_immutable_update('tenant_id', 'id', 'created_by', 'size_bytes', 'staging_volume_id', 'staging_key', 'created_at');
CREATE TRIGGER upload_filename_immutable BEFORE UPDATE ON upload
  FOR EACH ROW WHEN (NEW.filename IS DISTINCT FROM OLD.filename AND NEW.filename <> 'purged')
  EXECUTE FUNCTION reject_immutable_update('filename');

-- Destroys the content of one document: of an executing disposition batch (0036), or of a document in the trash that is
-- neither a record nor held (permanent deletion). Also clears what 0036 left behind: the ingest rows kept a reference to the
-- original's blob (so the garbage collector never freed it) and extracted values in review items and stage outputs.
CREATE OR REPLACE FUNCTION purge_document_content(p_document uuid) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
DECLARE
  v_versions integer;
  v_pages integer;
  v_renditions integer;
  v_trashed boolean;
  v_jobs uuid[];
BEGIN
  SELECT EXISTS (SELECT 1 FROM document WHERE id = p_document AND status = 'trashed' AND deleted_at IS NULL AND NOT is_record AND NOT legal_hold)
    INTO v_trashed;
  IF NOT v_trashed
     AND (NOT EXISTS (SELECT 1 FROM document WHERE id = p_document AND status = 'disposition_pending' AND deleted_at IS NULL)
          OR NOT EXISTS (SELECT 1 FROM disposition_item i JOIN disposition_batch b ON b.id = i.batch_id AND b.tenant_id = i.tenant_id
                          WHERE i.document_id = p_document AND i.open AND i.status = 'pending' AND b.status = 'executing')) THEN
    RAISE EXCEPTION 'document % is not part of an executing disposition batch and is not a trashed document', p_document USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT coalesce(array_agg(id), '{}') INTO v_jobs FROM ingest_job WHERE document_id = p_document OR target_document_id = p_document;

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

  -- Capture leftovers.
  UPDATE upload SET filename = 'purged', client_sha256 = NULL
   WHERE id IN (SELECT upload_id FROM ingest_item WHERE job_id = ANY (v_jobs));
  UPDATE ingest_item SET filename = 'purged', sha256 = NULL, mime = NULL WHERE job_id = ANY (v_jobs);
  UPDATE ingest_stage_run SET output = NULL, error = NULL WHERE job_id = ANY (v_jobs);
  UPDATE ingest_batch_row SET "values" = '{}'::jsonb, file_path = 'purged' WHERE job_id = ANY (v_jobs);
  UPDATE ingest_job
     SET result = NULL, errors = '[]'::jsonb, comment = NULL,
         status = CASE WHEN status IN ('queued', 'running', 'review') THEN 'cancelled' ELSE status END
   WHERE id = ANY (v_jobs);
  UPDATE review_item
     SET proposed = '{}'::jsonb, draft = NULL, decision = NULL, reasons = '[]'::jsonb,
         status = CASE WHEN status IN ('open', 'claimed') THEN 'rejected' ELSE status END
   WHERE document_id = p_document;

  -- Permanent deletion only: a disposition keeps the history of the document as evidence.
  IF v_trashed THEN
    DELETE FROM recent_document WHERE document_id = p_document;
    DELETE FROM acl_grant WHERE document_id = p_document;
    DELETE FROM notification WHERE document_id = p_document;
    DELETE FROM workflow_task_comment WHERE document_id = p_document;
    UPDATE workflow_task SET comment = NULL WHERE document_id = p_document;
    UPDATE workflow_event SET comment = NULL, data = NULL WHERE document_id = p_document;
  END IF;

  RETURN jsonb_build_object('versions', v_versions, 'pages', v_pages, 'renditions', v_renditions);
END
$$;

-- ---- permission documents.purge: the admin system role gets it; existing tenants are upgraded ----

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
             'admin.stamps','admin.tenant','capture.review','review.process','documents.purge','audit.read','acl.break_glass','ingest.read','ingest.admin']),
      ('indexer', 'Indexer', 'Reviews and indexes captured documents.', ARRAY['capture.review','review.process']),
      ('records-manager', 'Records manager', 'Retention, legal holds and disposition.',
       ARRAY['records.manage','records.legal_hold','records.dispose_approve']),
      ('auditor', 'Auditor', 'Reads and exports the audit log.', ARRAY['audit.read','audit.export','ingest.read'])
    ) AS s(key, name, description, permissions)
  ON CONFLICT (tenant_id, key) DO UPDATE SET permissions = excluded.permissions, system = true;
  SELECT id INTO admin_id FROM role WHERE tenant_id = t AND key = 'admin';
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
