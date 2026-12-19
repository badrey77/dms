/**
 * PIPE events (MASTER_PLAN §3.4): capture (ingest jobs) and content (renditions, text). Thin payloads:
 * ids and what changed; consumers re-read state. Frozen when a consumer starts (Phase 2+).
 */
import { z } from 'zod';
import { IngestErrorCode, IngestProfile, StageName } from '../ingest/ingest.js';
import { RenditionKind } from '../content/content-read.js';
import { defineEvent } from './define.js';

export const IngestCompleted = defineEvent({
  type: 'ingest.completed',
  version: 1,
  aggregateType: 'ingest_job',
  payload: z.object({
    jobId: z.uuid(),
    profile: IngestProfile,
    documentId: z.uuid().nullable(),
    versionId: z.uuid().nullable(),
    versionNo: z.number().int().positive().nullable(),
  }),
});

export const IngestFailed = defineEvent({
  type: 'ingest.failed',
  version: 1,
  aggregateType: 'ingest_job',
  payload: z.object({
    jobId: z.uuid(),
    profile: IngestProfile,
    stage: StageName.nullable(),
    code: IngestErrorCode,
    documentId: z.uuid().nullable(),
  }),
});

/**
 * A stage of an ingest job started or finished (T8.01/T8.42: live stage indicator in "My imports" and the pipeline
 * monitor). Thin: the consumer re-reads `GET /ingest/{id}` for the timeline. `status` is the stage run's status.
 */
export const IngestStageChanged = defineEvent({
  type: 'ingest.stage_changed',
  version: 1,
  aggregateType: 'ingest_job',
  payload: z.object({
    jobId: z.uuid(),
    profile: IngestProfile,
    stage: StageName,
    status: z.enum(['running', 'done', 'skipped', 'failed']),
    documentId: z.uuid().nullable(),
  }),
});

/** One event per version and kind produced by a stage (not one per page). */
export const RenditionCreated = defineEvent({
  type: 'rendition.created',
  version: 1,
  aggregateType: 'document_version',
  payload: z.object({
    versionId: z.uuid(),
    kind: RenditionKind,
    pageNos: z.array(z.number().int().positive()),
  }),
});

/**
 * The text of a version's pages was extracted (T3.21: the PDF text layer in `normalize`; Phase 8: OCR). Emitted
 * once per run that recorded new text (a re-run that finds everything recorded emits nothing). `pageNos` lists the
 * pages that have text; pages without (scans) are absent. Consumer: search (`search_page` rebuild, Phase 5), which
 * reads the text through `ContentService` (`page.text_blob_sha256`).
 */
export const DocumentTextExtracted = defineEvent({
  type: 'document.text_extracted',
  version: 1,
  aggregateType: 'document_version',
  payload: z.object({
    versionId: z.uuid(),
    source: z.enum(['text_layer', 'ocr']),
    pageCount: z.number().int().min(0),
    pageNos: z.array(z.number().int().positive()),
  }),
});

/**
 * A review item (D-20) was created, claimed, released, saved as draft, resolved or rejected. Thin: the consumer
 * re-reads `GET /review-items/{id}`. Drives the review queue badge (SSE `review.updated`).
 */
export const ReviewUpdated = defineEvent({
  type: 'review.updated',
  version: 1,
  aggregateType: 'review_item',
  payload: z.object({
    reviewItemId: z.uuid(),
    jobId: z.uuid(),
    documentId: z.uuid(),
    kind: z.enum(['created', 'claimed', 'released', 'draft', 'reclassified', 'resolved', 'rejected']),
    status: z.enum(['open', 'claimed', 'resolved', 'rejected']),
  }),
});

/**
 * The progress of a bulk batch changed (T10.20): a row's job reached a terminal state, or the batch was created or cancelled.
 * Thin: the consumer re-reads `GET /ingest/batches/{id}`. Drives the batch view (SSE `batch.updated`).
 */
export const BatchUpdated = defineEvent({
  type: 'batch.updated',
  version: 1,
  aggregateType: 'ingest_batch',
  payload: z.object({
    batchId: z.uuid(),
    status: z.enum(['open', 'running', 'completed', 'failed', 'cancelled']),
  }),
});

export const PIPE_EVENTS = [IngestCompleted, IngestFailed, IngestStageChanged, RenditionCreated, DocumentTextExtracted, ReviewUpdated, BatchUpdated] as const;
