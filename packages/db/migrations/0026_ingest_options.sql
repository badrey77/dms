-- Phase 8 (T8.21, T8.23, T8.24): per-job options (OCR language), and the admin pipeline monitor's access path.

-- Options chosen at submission: today `ocrLanguage` (tesseract spec or `auto`). Read by the `ocr` stage.
ALTER TABLE ingest_job ADD COLUMN options jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(options) = 'object');

-- GET /admin/jobs?status=&stage= and GET /admin/pipeline/stats (counts by status and stage), newest first.
-- The unfiltered monitor listing (newest first, keyset on created_at, id).
CREATE INDEX ingest_job_created_idx ON ingest_job (tenant_id, created_at DESC, id DESC);
CREATE INDEX ingest_job_stage_idx ON ingest_job (tenant_id, stage, status, created_at DESC, id DESC);

-- Ocr pages of the month for the usage meter (kind ocr_words produced by the sidecar /ocr), cheap to count.
CREATE INDEX rendition_ocr_month_idx ON rendition (tenant_id, created_at) WHERE kind = 'ocr_words' AND produced_by = 'imaging/ocr';
