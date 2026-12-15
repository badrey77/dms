import { z } from 'zod';

/** Template lifecycle (T4.01): draft (admins only), active (assignable), retired (kept for existing documents). */
export const TEMPLATE_STATUSES = ['draft', 'active', 'retired'] as const;
export const TemplateStatusSchema = z.enum(TEMPLATE_STATUSES).meta({ id: 'TemplateStatus' });
export type TemplateStatus = z.infer<typeof TemplateStatusSchema>;

/** The template of a document (`Document.template`, `DocumentMetadata.template`). */
export const TemplateRefSchema = z
  .object({ id: z.uuid(), key: z.string(), name: z.string(), status: TemplateStatusSchema })
  .meta({ id: 'TemplateRef' });
export type TemplateRef = z.infer<typeof TemplateRefSchema>;
