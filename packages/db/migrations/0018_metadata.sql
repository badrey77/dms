-- 0018 Phase 4 "Metadata" (CORE): templates and fields (T4.01), typed EAV values (T4.02), tags (T4.03) and
-- document links (T4.04). D-21: typed EAV; template changes are additive. D-32/D-33: every table is tenant-owned
-- with forced RLS and composite FKs. Values are not versioned with content; history comes from audit diffs (T4.05).

-- ---- T4.01 templates ----

CREATE TABLE template (
  tenant_id            uuid NOT NULL REFERENCES tenant (id),
  id                   uuid NOT NULL,
  key                  text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,62}$'),
  name                 text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description          text CHECK (length(description) <= 2000),
  doc_type             text CHECK (length(doc_type) <= 100),
  -- draft: admins only; active: assignable; retired: kept for existing documents, not assignable.
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'retired')),
  -- Reserved for PIPE (Phase 9): classification rules and template-level extraction hints. Opaque here.
  classification_rules jsonb,
  extraction_hints     jsonb,
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  row_version          integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, key),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE UNIQUE INDEX template_name_uq ON template (tenant_id, lower(name));
CREATE TRIGGER template_updated_at BEFORE UPDATE ON template FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('template');

CREATE TABLE template_field (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  template_id      uuid NOT NULL,
  key              text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,62}$'),
  label            text NOT NULL CHECK (length(label) BETWEEN 1 AND 200),
  type             text NOT NULL CHECK (type IN ('text', 'longtext', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'user', 'lookup')),
  required         boolean NOT NULL DEFAULT false,
  multi            boolean NOT NULL DEFAULT false,
  -- {regex, minLength, maxLength, min, max, decimals, options[{value,label}], currency, lookup{connector,entity}}
  validation       jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(validation) = 'object'),
  default_value    jsonb,
  help             text CHECK (length(help) <= 1000),
  searchable       boolean NOT NULL DEFAULT true,
  sort_order       integer NOT NULL,
  -- D-21: a field is retired, never deleted once it has values; its values stay readable.
  retired          boolean NOT NULL DEFAULT false,
  -- Reserved for PIPE (Phase 9): per-field extraction hints (zone, regex, anchors). Opaque here.
  extraction_hints jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, template_id, key),
  FOREIGN KEY (tenant_id, template_id) REFERENCES template (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX template_field_template_idx ON template_field (tenant_id, template_id, sort_order);
CREATE TRIGGER template_field_updated_at BEFORE UPDATE ON template_field FOR EACH ROW EXECUTE FUNCTION set_updated_at();
SELECT create_tenant_table_policy('template_field');

-- ---- T4.02 the document's template and its typed values ----

ALTER TABLE document ADD COLUMN template_id uuid;
ALTER TABLE document ADD CONSTRAINT document_template_fk FOREIGN KEY (tenant_id, template_id) REFERENCES template (tenant_id, id);
-- ETag of GET/PUT /documents/{id}/metadata and PUT …/template (separate from row_version: a rename does not make the
-- metadata form stale, and a metadata save does not make the document stale).
ALTER TABLE document ADD COLUMN metadata_version integer NOT NULL DEFAULT 0;
ALTER TABLE document ADD COLUMN metadata_updated_at timestamptz;
ALTER TABLE document ADD COLUMN metadata_updated_by uuid;
ALTER TABLE document ADD CONSTRAINT document_metadata_updated_by_fk FOREIGN KEY (tenant_id, metadata_updated_by) REFERENCES "user" (tenant_id, id);
CREATE INDEX document_template_idx ON document (tenant_id, template_id) WHERE template_id IS NOT NULL;

-- One row per value (multi fields: one row per item, ordinal 0..n-1). Exactly one typed column is set, except money
-- (value_num = amount, value_text = currency). Per-type indexes serve Phase 5 equality and range search.
CREATE TABLE field_value (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  document_id uuid NOT NULL,
  field_id    uuid NOT NULL,
  ordinal     smallint NOT NULL DEFAULT 0 CHECK (ordinal >= 0),
  value_text  text,
  value_num   numeric,
  value_date  date,
  value_ts    timestamptz,
  value_bool  boolean,
  value_uuid  uuid,
  confidence  real CHECK (confidence BETWEEN 0 AND 1),
  source      text NOT NULL DEFAULT 'user' CHECK (source IN ('user', 'extraction', 'import', 'lookup')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id, field_id, ordinal),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, field_id) REFERENCES template_field (tenant_id, id),
  CHECK (num_nonnulls(value_text, value_num, value_date, value_ts, value_bool, value_uuid) BETWEEN 1 AND 2)
);
CREATE INDEX field_value_text_idx ON field_value (tenant_id, field_id, value_text) WHERE value_text IS NOT NULL;
CREATE INDEX field_value_num_idx ON field_value (tenant_id, field_id, value_num) WHERE value_num IS NOT NULL;
CREATE INDEX field_value_date_idx ON field_value (tenant_id, field_id, value_date) WHERE value_date IS NOT NULL;
CREATE INDEX field_value_ts_idx ON field_value (tenant_id, field_id, value_ts) WHERE value_ts IS NOT NULL;
CREATE INDEX field_value_uuid_idx ON field_value (tenant_id, field_id, value_uuid) WHERE value_uuid IS NOT NULL;
CREATE INDEX field_value_field_idx ON field_value (tenant_id, field_id);
SELECT create_tenant_table_policy('field_value');

-- ---- T4.03 tags ----

CREATE TABLE tag (
  tenant_id  uuid NOT NULL REFERENCES tenant (id),
  id         uuid NOT NULL,
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name = btrim(name)),
  color      text CHECK (color ~ '^#[0-9a-f]{6}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
-- Case-insensitive unique names; text_pattern_ops serves the autocomplete prefix match (GET /tags?q=).
CREATE UNIQUE INDEX tag_name_uq ON tag (tenant_id, lower(name));
CREATE INDEX tag_name_prefix_idx ON tag (tenant_id, lower(name) text_pattern_ops);
SELECT create_tenant_table_policy('tag');

CREATE TABLE document_tag (
  tenant_id   uuid NOT NULL REFERENCES tenant (id),
  id          uuid NOT NULL,
  document_id uuid NOT NULL,
  tag_id      uuid NOT NULL,
  added_by    uuid,
  added_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, document_id, tag_id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, tag_id) REFERENCES tag (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, added_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX document_tag_tag_idx ON document_tag (tenant_id, tag_id);
SELECT create_tenant_table_policy('document_tag');

-- ---- T4.04 links (Repository context, MASTER_PLAN §3.3) ----

-- D-21: CONC's link types plus reply_to. `related` is symmetric (one row, either direction).
CREATE TABLE document_link (
  tenant_id        uuid NOT NULL REFERENCES tenant (id),
  id               uuid NOT NULL,
  from_document_id uuid NOT NULL,
  to_document_id   uuid NOT NULL,
  link_type        text NOT NULL CHECK (link_type IN ('related', 'reference', 'supersedes', 'attachment_of', 'reply_to', 'email_parent')),
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, from_document_id, to_document_id, link_type),
  CHECK (from_document_id <> to_document_id),
  FOREIGN KEY (tenant_id, from_document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, to_document_id) REFERENCES document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, created_by) REFERENCES "user" (tenant_id, id)
);
CREATE INDEX document_link_to_idx ON document_link (tenant_id, to_document_id);
SELECT create_tenant_table_policy('document_link');
