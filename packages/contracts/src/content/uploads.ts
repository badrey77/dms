/**
 * Uploads (Content context, PIPE). Phase 1 contract stubs (T0.24; D-13, D-36, D-38).
 *
 *   POST /api/v1/uploads                 Idempotency-Key required -> 201 CreateUploadResponse
 *   POST /api/v1/uploads/{id}/complete   -> 200 Upload (HEAD size check only; hashing is in `scan`)
 *   GET  /api/v1/uploads/{id}            -> 200 Upload (creator only, else 404)
 *
 * Bytes never pass through the API: the client PUTs to presigned URLs in `dms-staging`, under
 * `tenants/<tenantId>/uploads/<uploadId>`.
 */
import { z } from 'zod';

/** 2 GiB (Q-12); the tenant quota may lower it (`QUOTA_EXCEEDED`). */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
/** Above this size the API returns multipart part URLs instead of one PUT (D-13). */
export const SINGLE_PUT_MAX_BYTES = 64 * 1024 * 1024;
/** Part size used for multipart uploads (all parts but the last). */
export const MULTIPART_PART_BYTES = 16 * 1024 * 1024;

export const Sha256Hex = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'lowercase hex sha256')
  .describe('Lowercase hex SHA-256');

export const UploadStatus = z.enum(['pending', 'uploaded', 'consumed', 'expired']);
export type UploadStatus = z.infer<typeof UploadStatus>;

export const CreateUploadRequest = z
  .object({
    filename: z
      .string()
      .min(1)
      .max(255)
      .describe('Original file name, used for display and MIME hints only'),
    size: z
      .number()
      .int()
      .min(1)
      .max(MAX_UPLOAD_BYTES)
      .describe('Exact size in bytes; verified at complete and in scan'),
    contentType: z
      .string()
      .min(1)
      .max(255)
      .describe('Client-declared MIME type; the scan stage sniffs the real type'),
    sha256: Sha256Hex.optional().describe(
      'Optional client hash; a hint, always recomputed server-side',
    ),
  })
  .strict()
  .meta({ id: 'CreateUploadRequest' });
export type CreateUploadRequest = z.infer<typeof CreateUploadRequest>;

export const PresignedRequest = z.object({
  method: z.literal('PUT'),
  url: z.string().url(),
  /** Headers the client must send exactly (content-type, SSE headers). */
  headers: z.record(z.string(), z.string()),
  expiresAt: z.string().datetime(),
});
export type PresignedRequest = z.infer<typeof PresignedRequest>;

export const PresignedPart = PresignedRequest.extend({
  partNumber: z.number().int().min(1).max(10_000),
});
export type PresignedPart = z.infer<typeof PresignedPart>;

export const UploadTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('single'), request: PresignedRequest }),
  z.object({
    kind: z.literal('multipart'),
    partSize: z.number().int().positive(),
    parts: z.array(PresignedPart).min(1),
  }),
]);
export type UploadTarget = z.infer<typeof UploadTarget>;

export const Upload = z
  .object({
    id: z.string().uuid(),
    status: UploadStatus,
    filename: z.string(),
    size: z.number().int(),
    contentType: z.string(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .meta({ id: 'Upload' });
export type Upload = z.infer<typeof Upload>;

export const CreateUploadResponse = Upload.extend({
  target: UploadTarget,
}).meta({ id: 'CreateUploadResponse' });
export type CreateUploadResponse = z.infer<typeof CreateUploadResponse>;

export const CompletedPart = z.object({
  partNumber: z.number().int().min(1).max(10_000),
  etag: z.string().min(1),
});

/** `parts` is required for multipart uploads (ascending part numbers) and forbidden for single PUTs. */
export const CompleteUploadRequest = z
  .object({
    parts: z.array(CompletedPart).min(1).max(10_000).optional(),
  })
  .strict()
  .meta({ id: 'CompleteUploadRequest' });
export type CompleteUploadRequest = z.infer<typeof CompleteUploadRequest>;

/** Problem `code`s specific to uploads (problem+json, CONC §4). */
export const UploadErrorCode = z.enum([
  'UPLOAD_NOT_FOUND',
  'UPLOAD_EXPIRED',
  'UPLOAD_NOT_COMPLETE',
  'UPLOAD_SIZE_MISMATCH',
  'UPLOAD_ALREADY_CONSUMED',
  'FILE_TOO_LARGE',
  'QUOTA_EXCEEDED',
]);
export type UploadErrorCode = z.infer<typeof UploadErrorCode>;
