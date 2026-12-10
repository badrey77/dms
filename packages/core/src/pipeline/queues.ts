import { z } from 'zod';
import { StageName } from '@dms/contracts';
import { defineQueue, type QueueDefinition } from '@dms/queue';

/** Payload of every `ingest.<stage>` job and of `ingest.dlq` (pg-boss copies the data there). */
export const StageJobPayload = z.object({ jobId: z.uuid(), stage: StageName });
export type StageJobPayload = z.infer<typeof StageJobPayload>;

export const INGEST_DLQ_NAME = 'ingest.dlq';

/** Dead-letter queue: exhausted or expired stage jobs land here and fail their ingest job (T1.23). */
export const INGEST_DLQ = defineQueue<StageJobPayload>(INGEST_DLQ_NAME, {
  retryLimit: 5,
  retryDelay: 5,
  expireInSeconds: 60,
  parse: (d) => StageJobPayload.parse(d),
});

/** Per-stage retry and expiry policy (PIPE §2.5): heavy stages get longer budgets. */
const STAGE_POLICY: Record<StageName, { retryLimit: number; expireInSeconds: number }> = {
  scan: { retryLimit: 4, expireInSeconds: 15 * 60 },
  register: { retryLimit: 4, expireInSeconds: 120 },
  normalize: { retryLimit: 4, expireInSeconds: 15 * 60 },
  cleanup: { retryLimit: 3, expireInSeconds: 15 * 60 },
  ocr: { retryLimit: 3, expireInSeconds: 30 * 60 },
  classify: { retryLimit: 4, expireInSeconds: 120 },
  extract: { retryLimit: 4, expireInSeconds: 300 },
  validate: { retryLimit: 4, expireInSeconds: 120 },
  file: { retryLimit: 4, expireInSeconds: 120 },
};

/** One queue per stage (`ingest.scan`, …), chained by the orchestrator in the same transaction (D-07). */
export const STAGE_QUEUES: Record<StageName, QueueDefinition<StageJobPayload>> = Object.fromEntries(
  StageName.options.map((stage) => [
    stage,
    defineQueue<StageJobPayload>(`ingest.${stage}`, {
      ...STAGE_POLICY[stage],
      retryDelay: 10,
      retryBackoff: true,
      deadLetter: INGEST_DLQ_NAME,
      parse: (d) => StageJobPayload.parse(d),
    }),
  ]),
) as Record<StageName, QueueDefinition<StageJobPayload>>;

/** Per tenant (fanned out by a platform cron): expire stale uploads and drop their staging objects (T1.21). */
export const UPLOAD_EXPIRE = defineQueue<{ batch: number }>('upload.expire', {
  retryLimit: 3,
  expireInSeconds: 300,
});
