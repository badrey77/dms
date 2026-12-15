-- 0020 Search projection (T5.02, CONC §2.5, D-37).
--
-- Written only by the search indexer (worker consumer `search`, and the reindex job). Read by PgSearchProvider,
-- which still checks visibility against the live document/folder rows (acl_id, status, trash), so a projection
-- that lags behind never widens what a user sees.

-- One configuration for every tenant in v1: no stemming, accents folded (D-37 per-tenant language: later).
CREATE TEXT SEARCH CONFIGURATION dms_search (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION dms_search
  ALTER MAPPING FOR asciiword, asciihword, hword_asciipart, word, hword, hword_part WITH unaccent, simple;

CREATE TABLE search_document (
  tenant_id         uuid NOT NULL REFERENCES tenant (id),
  id                uuid NOT NULL,                     -- = document id
  folder_id         uuid NOT NULL,
  folder_path       ltree NOT NULL,
  acl_id            uuid NOT NULL,
  status            doc_status NOT NULL,
  created_by        uuid,
  template_id       uuid,
  name              text NOT NULL,
  tags              text[] NOT NULL DEFAULT '{}',
  -- Searchable template field values by key, typed JSON arrays: {"vendor": ["Acme SA"], "amount": [1240.5]}.
  fields            jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- name, tags and text field values: the fuzzy (~) target.
  meta_text         text NOT NULL DEFAULT '',
  tsv               tsvector NOT NULL,
  version_id        uuid,
  version_no        integer,
  mime              text,
  page_count        integer,
  -- Page text folded into tsv (characters) and whether it was capped.
  content_chars     integer NOT NULL DEFAULT 0,
  content_truncated boolean NOT NULL DEFAULT false,
  -- The version whose page text is in search_page / tsv (null: none yet).
  text_version_id   uuid,
  doc_created_at    timestamptz NOT NULL,
  doc_updated_at    timestamptz NOT NULL,
  indexed_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, id) REFERENCES document (tenant_id, id) ON DELETE CASCADE
);
-- GIN indexes serve the OpenSearch-free plan once ts_match_vq is LEAKPROOF; under forced RLS the planner filters.
CREATE INDEX search_document_tsv_idx ON search_document USING gin (tsv);
CREATE INDEX search_document_acl_idx ON search_document (tenant_id, acl_id);
CREATE INDEX search_document_template_idx ON search_document (tenant_id, template_id);
CREATE INDEX search_document_path_idx ON search_document USING gist (folder_path);
CREATE INDEX search_document_name_trgm_idx ON search_document USING gin (lower(name) gin_trgm_ops);
SELECT create_tenant_table_policy('search_document');

CREATE TABLE search_page (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  document_id uuid NOT NULL,
  version_id  uuid NOT NULL,
  page_no     integer NOT NULL CHECK (page_no > 0),
  text        text NOT NULL,                          -- capped at 100,000 characters (ts_headline source)
  tsv         tsvector NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id, page_no),
  FOREIGN KEY (tenant_id, document_id) REFERENCES search_document (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX search_page_tsv_idx ON search_page USING gin (tsv);
SELECT create_tenant_table_policy('search_page');
