-- Arabic presentation forms (U+FB50-FDFF, U+FE70-FEFC, lam-alef ligatures included) fold to base letters, so that
-- text extracted from older PDFs is found by a search typed with ordinary letters.
-- Mirrored by `foldSearchText` in @dms/domain/search-query: change both together.
--
-- No rows are rewritten here and no index depends on dms_fold. The stored search vectors of documents that contain
-- presentation forms are rebuilt by `POST /api/v1/admin/search/reindex` (or `POST /api/v1/admin/text/reextract`,
-- which also extracts the text again); run one of them once after the upgrade.

-- NFKC of the presentation-form characters only: NFKC over the whole string would change Latin text (ligatures,
-- superscripts, full-width forms).
CREATE FUNCTION dms_base_letters(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT coalesce(string_agg(
           CASE WHEN c ~ E'[\uFB50-\uFDFF\uFE70-\uFEFC]' THEN btrim(normalize(c, NFKC)) ELSE c END, '' ORDER BY n), '')
    FROM regexp_split_to_table(t, '') WITH ORDINALITY AS s(c, n)
$$;

CREATE OR REPLACE FUNCTION dms_fold(t text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
  SELECT translate(
    regexp_replace(normalize(CASE WHEN t ~ E'[\uFB50-\uFDFF\uFE70-\uFEFC]' THEN dms_base_letters(t) ELSE t END, NFC),
                   E'[\u064B-\u065F\u0670\u0640]', '', 'g'),
    E'\u0622\u0623\u0625\u0671\u0649\u0629\u0660\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u06F0\u06F1\u06F2\u06F3\u06F4\u06F5\u06F6\u06F7\u06F8\u06F9',
    E'\u0627\u0627\u0627\u0627\u064A\u06470123456789' || '0123456789')
$$;
