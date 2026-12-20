/**
 * Redaction events (CORE, Phase 11; D-18). Thin: consumers re-read through the API. `aggregateId` = the redaction run id.
 *  - `redaction.requested`: the apply request was accepted (the sidecar burn-in runs next);
 *  - `redaction.started`: the worker began the run;
 *  - `redaction.applied`: the redacted copy exists and the marks are `applied` (search re-indexes the redacted text);
 *  - `redaction.failed`: the run failed for good (the marks stay `pending`; applying again starts a new revision).
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

const RunPayload = z.object({
  runId: z.uuid(),
  documentId: z.uuid(),
  versionId: z.uuid(),
  versionNo: z.number().int(),
  revision: z.number().int().min(1),
});

export const RedactionRequested = defineEvent({ type: 'redaction.requested', version: 1, aggregateType: 'redaction_run', payload: RunPayload.extend({ markCount: z.number().int() }) });
export const RedactionStarted = defineEvent({ type: 'redaction.started', version: 1, aggregateType: 'redaction_run', payload: RunPayload });
export const RedactionApplied = defineEvent({ type: 'redaction.applied', version: 1, aggregateType: 'redaction_run', payload: RunPayload.extend({ markCount: z.number().int(), pageCount: z.number().int() }) });
export const RedactionFailed = defineEvent({ type: 'redaction.failed', version: 1, aggregateType: 'redaction_run', payload: RunPayload.extend({ code: z.string() }) });

export const REDACTION_EVENTS = [RedactionRequested, RedactionStarted, RedactionApplied, RedactionFailed] as const;
