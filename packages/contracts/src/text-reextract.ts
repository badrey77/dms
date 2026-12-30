/**
 * Re-extraction of document text (docs/planning/loose-ends-interfaces.md). Permission `admin.pipeline`.
 *   POST /admin/text/reextract   {folderId?, documentId?}   202 {jobId}
 */
import { z } from 'zod';

export const TextReextractRequestSchema = z
  .object({
    folderId: z.uuid().optional().describe('Only the documents in this folder and its subfolders'),
    documentId: z.uuid().optional().describe('Only this document'),
  })
  .refine((v) => !(v.folderId && v.documentId), { message: 'Give folderId or documentId, not both', path: ['documentId'] })
  .meta({ id: 'TextReextractRequest' });
export type TextReextractRequest = z.infer<typeof TextReextractRequestSchema>;

export const TextReextractAcceptedSchema = z.object({ jobId: z.string() }).meta({ id: 'TextReextractAccepted' });
export type TextReextractAccepted = z.infer<typeof TextReextractAcceptedSchema>;
