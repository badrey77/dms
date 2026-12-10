import { z } from 'zod';

export const HealthStatusSchema = z.enum(['ok', 'error']);

/** `GET /health/live` and `GET /health/ready` (ready lists each dependency). */
export const HealthSchema = z
  .object({
    status: HealthStatusSchema,
    checks: z
      .record(z.string(), z.object({ status: HealthStatusSchema, detail: z.string().optional() }))
      .optional(),
  })
  .meta({ id: 'Health' });
export type Health = z.infer<typeof HealthSchema>;
