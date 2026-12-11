-- 0030 Content (PIPE, T3.22): cross-process single-flight for lazy renditions.
--
-- `RenditionService.getOrCreate` renders a missing rendition (a page image past the eager window, a page's
-- text layer of a version processed before Phase 3) on first request. Several API replicas and workers can ask
-- for the same one at once: the first inserts a claim row and calls the sidecar (outside any transaction), the
-- others wait for the rendition row to appear. A claim past `expires_at` (its holder crashed or timed out) is
-- taken over. The row is deleted when the holder finishes, so the table only holds work in progress.
--
-- Identity is the rendition's (D-15): version, kind, page (0 for document-level renditions), params hash.
CREATE TABLE rendition_claim (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL DEFAULT gen_random_uuid(),
  version_id  uuid NOT NULL,
  kind        text NOT NULL,
  page_no     integer NOT NULL DEFAULT 0 CHECK (page_no >= 0),
  params_hash text NOT NULL,
  -- Diagnostics only: `<service>:<host>:<pid>` of the holder.
  claimed_by  text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, version_id, kind, page_no, params_hash),
  FOREIGN KEY (tenant_id, version_id) REFERENCES document_version (tenant_id, id) ON DELETE CASCADE
);
SELECT create_tenant_table_policy('rendition_claim');
