-- Phase 8 (T8.02): Arabic-aware search and OCR language settings.

-- The one normalisation applied to every text that enters to_tsvector (index time) or a tsquery (query time).
-- Mirrored by `foldSearchText` in @dms/domain/search-query: change both together.
--   NFC; remove tashkeel (U+064B-U+065F, U+0670) and tatweel (U+0640);
--   alef forms U+0622 U+0623 U+0625 U+0671 -> U+0627; alef maqsura U+0649 -> ya U+064A; teh marbuta U+0629 -> heh U+0647;
--   Arabic-Indic (U+0660-0669) and Persian (U+06F0-06F9) digits -> ASCII.
-- Latin text passes through unchanged (apart from NFC), so English and French results do not change.
CREATE FUNCTION dms_fold(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT translate(
    regexp_replace(normalize(t, NFC), E'[\u064B-\u065F\u0670\u0640]', '', 'g'),
    E'\u0622\u0623\u0625\u0671\u0649\u0629\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06F0\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7\u06F8\u06F9',
    E'\u0627\u0627\u0627\u0627\u064A\u06470123456789' || '0123456789')
$$;

-- Reindex what already exists: pages and documents whose text has Arabic-script characters get the folded lexemes
-- (added to the stored vectors; `POST /admin/search/reindex` rebuilds them cleanly).
UPDATE search_page SET tsv = to_tsvector('dms_search'::regconfig, dms_fold(text))
 WHERE text ~ E'[\u0600-\u06FF]';
UPDATE search_document sd
   SET tsv = sd.tsv
     || setweight(to_tsvector('dms_search'::regconfig, dms_fold(sd.name || ' ' || array_to_string(sd.tags, ' '))), 'A')
     || setweight(to_tsvector('dms_search'::regconfig, dms_fold(coalesce((SELECT string_agg(sp.text, E'\n') FROM search_page sp WHERE sp.tenant_id = sd.tenant_id AND sp.document_id = sd.id), ''))), 'C')
 WHERE sd.name ~ E'[\u0600-\u06FF]'
    OR EXISTS (SELECT 1 FROM search_page sp WHERE sp.tenant_id = sd.tenant_id AND sp.document_id = sd.id AND sp.text ~ E'[\u0600-\u06FF]');

-- OCR language defaults (T8.02): tenant-wide and per folder. NULL = inherit (folder -> tenant -> OCR_DEFAULT_LANGUAGE).
ALTER TABLE tenant ADD COLUMN ocr_language text CHECK (ocr_language ~ '^(auto|[a-z]{3}(\+[a-z]{3})*)$');
ALTER TABLE folder ADD COLUMN ocr_language text CHECK (ocr_language ~ '^(auto|[a-z]{3}(\+[a-z]{3})*)$');

-- The worker reads the tenant default through this window (tenant is a platform table; same pattern as tenant_upload_limits).
CREATE VIEW tenant_ocr_settings WITH (security_barrier) AS
  SELECT t.ocr_language FROM tenant t WHERE t.id = app_current_tenant();
GRANT SELECT ON tenant_ocr_settings TO dms_api, dms_worker;
