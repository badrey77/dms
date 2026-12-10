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

export const PIPE_EVENTS = [IngestCompleted, IngestFailed, RenditionCreated] as const;
