// Phase 10 adapter over the generated client (UI stream, T10.40-T10.41): bulk import with a CSV manifest, batch progress, capture sources and
// tenant maintenance. Shapes come from the generated model; see docs/planning/phase10-interfaces.md.
import type { CreateIngestBatchBody } from '../generated/model';
import { createIngestBatch } from '../generated/endpoints/ingest/ingest';
import { newIdempotencyKey } from '../phase1/api';

export {
  getGetIngestBatchQueryKey,
  getIngestBatch,
  getListIngestBatchRowsQueryKey,
  getListIngestBatchesQueryKey,
  listIngestBatchRows,
  listIngestBatches,
} from '../generated/endpoints/ingest/ingest';
export {
  createCaptureSource,
  deleteCaptureSource,
  getListCaptureSourcesQueryKey,
  getListMaintenanceRunsQueryKey,
  listCaptureSources,
  listMaintenanceRuns,
  pollCaptureSource,
  runMaintenance,
  updateCaptureSource,
  useCreateCaptureSource,
  useDeleteCaptureSource,
  useListCaptureSources,
  useListMaintenanceRuns,
  usePollCaptureSource,
  useRunMaintenance,
  useUpdateCaptureSource,
} from '../generated/endpoints/admin/admin';

/** Root of the batch queries (list, one batch, its rows); the realtime `batch.updated` event invalidates it. */
export const BATCH_QUERY_ROOT = '/api/v1/ingest/batches';

/**
 * `POST /ingest/batches`. A dry run never needs an `Idempotency-Key` (it creates nothing); a real run does, and the same key with the same
 * request returns the same batch, so a double click or a retry after a network error never imports twice. The generated fetch function
 * takes no header parameters, so the key goes through the request options.
 */
export function submitIngestBatch(body: CreateIngestBatchBody, idempotencyKey = newIdempotencyKey()) {
  return createIngestBatch(body, body.dryRun ? undefined : { headers: { 'Idempotency-Key': idempotencyKey } });
}
