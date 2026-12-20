/**
 * Redaction burn-in (CORE + PIPE, Phase 11; D-18).
 *
 *   POST /api/v1/documents/{id}/versions/{n}/redactions/apply   {reason}   -> 202 RedactionAccepted (needs REDACT)
 *   GET  /api/v1/documents/{id}/versions/{n}/redactions                    -> 200 RedactionRunList (READ_CONTENT)
 *   GET  /api/v1/documents/{id}/versions/{n}/text/find?q=&page=            -> 200 TextMatchList (READ_CONTENT)
 */
import { z } from 'zod';
import { UserSummarySchema } from '../iam.js';

export const ApplyReason = z.string().trim().min(1).max(500);

export const ApplyRedactions = z.object({ reason: ApplyReason }).meta({ id: 'ApplyRedactions' });
export type ApplyRedactions = z.infer<typeof ApplyRedactions>;

export const RedactionRunStatus = z.enum(['requested', 'running', 'completed', 'failed']);
export type RedactionRunStatus = z.infer<typeof RedactionRunStatus>;

export const RedactionAccepted = z
  .object({
    operationId: z.string().uuid().describe('The redaction run id (same as `GET .../redactions` items[].id)'),
    revision: z.number().int().min(1),
    status: z.literal('requested'),
    markCount: z.number().int().min(1).describe('Pending marks this request applies'),
  })
  .meta({ id: 'RedactionAccepted' });
export type RedactionAccepted = z.infer<typeof RedactionAccepted>;

export const RedactionRun = z
  .object({
    id: z.string().uuid(),
    documentId: z.string().uuid(),
    versionNo: z.number().int().min(1),
    revision: z.number().int().min(1),
    status: RedactionRunStatus,
    reason: z.string(),
    markCount: z.number().int().min(0),
    requestedBy: UserSummarySchema.nullable(),
    requestedAt: z.string().datetime(),
    startedAt: z.string().datetime().nullable(),
    completedAt: z.string().datetime().nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
  })
  .meta({ id: 'RedactionRun' });
export type RedactionRun = z.infer<typeof RedactionRun>;

export const RedactionRunList = z
  .object({ versionNo: z.number().int().min(1), items: z.array(RedactionRun).describe('Newest revision first') })
  .meta({ id: 'RedactionRunList' });
export type RedactionRunList = z.infer<typeof RedactionRunList>;

export const FindTextQuery = z.object({
  q: z.string().trim().min(2).max(200).describe('Phrase to find (case and accent insensitive, whitespace-tolerant)'),
  page: z.coerce.number().int().min(1).optional().describe('Only this page'),
});
export type FindTextQuery = z.infer<typeof FindTextQuery>;

export const FindTextParams = z.object({ id: z.string().uuid(), n: z.coerce.number().int().min(1).describe('Version number') });
export const ApplyRedactionsParams = FindTextParams;

const Box = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().min(0).max(1), h: z.number().min(0).max(1) });

/** One occurrence of the phrase: one box per text line it spans (page fractions, same frame as redaction marks). */
export const TextMatch = z
  .object({
    page: z.number().int().min(1),
    text: z.string().describe('The matched text as read from the page'),
    boxes: z.array(Box).min(1).describe('One box per line, ready to become redaction marks'),
  })
  .meta({ id: 'TextMatch' });
export type TextMatch = z.infer<typeof TextMatch>;

export const TextMatchList = z
  .object({
    versionNo: z.number().int().min(1),
    query: z.string(),
    matches: z.array(TextMatch),
    truncated: z.boolean().describe('More than 500 matches: the list is cut'),
  })
  .meta({ id: 'TextMatchList' });
export type TextMatchList = z.infer<typeof TextMatchList>;
