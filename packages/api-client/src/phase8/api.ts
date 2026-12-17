// Phase 8 adapter over the generated model (UI stream, T8.40-T8.44): admin pipeline routes, OCR language choices and the
// realtime stream URL. Shapes come from the generated client; see docs/planning/phase8-interfaces.md §6, §8, §9 and the UI section.
import { retryAdminJob as generatedRetryAdminJob } from '../generated/endpoints/admin/admin';
import type { RetryAdminJobParams } from '../generated/model';
import { newIdempotencyKey } from '../phase1/api';

export {
  bulkRetryAdminJobs,
  cancelAdminJob,
  getGetPipelineStatsQueryKey,
  getListAdminJobsQueryKey,
  getPipelineStats,
  listAdminJobs,
} from '../generated/endpoints/admin/admin';

/** Same list as `OCR_LANGUAGE_CHOICES` in `@dms/contracts` (the pickers; the field accepts any Tesseract spec the sidecar has). */
export const OCR_LANGUAGE_CHOICES = ['auto', 'eng', 'ara', 'ara+eng', 'fra', 'fas', 'urd'] as const;
export type OcrLanguageChoice = (typeof OCR_LANGUAGE_CHOICES)[number];

/** Pipeline order of the stages (`PIPELINE_STAGES`), used to offer "Retry from <stage>" up to the failed one. */
export const PIPELINE_STAGE_ORDER = ['scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'extract', 'validate', 'file'] as const;

/**
 * `POST /admin/jobs/{id}/retry?fromStage=`: the OpenAPI document declares the required Idempotency-Key header, but the
 * generated fetch functions take no header parameters (same as `retryIngestJob`), so it is added through the request options.
 */
export function retryAdminJobFromStage(id: string, fromStage?: RetryAdminJobParams['fromStage'], idempotencyKey = newIdempotencyKey()) {
  return generatedRetryAdminJob(id, fromStage ? { fromStage } : undefined, { headers: { 'Idempotency-Key': idempotencyKey } });
}

/** The tab's realtime stream (SSE). One `EventSource` per tab; see `apps/web/src/lib/realtime.ts`. */
export const REALTIME_STREAM_URL = '/api/v1/me/stream';
