import { openEnvelope, PermanentJobError } from './envelope.js';
import type { JobHandler, JobObserver, JobOutcome } from './job-queue.js';
import type { QueueDefinition } from './queue-definition.js';

export interface RawJob {
  id: string;
  data: unknown;
  retryCount: number;
  signal: AbortSignal;
}

export interface Settled {
  outcome: JobOutcome;
  error?: unknown;
}

/** Opens the envelope, runs the handler and classifies the result. Shared by all adapters. */
export async function processJob<P extends object>(
  def: QueueDefinition<P>,
  raw: RawJob,
  handler: JobHandler<P>,
  observer?: JobObserver,
): Promise<Settled> {
  const started = performance.now();
  let settled: Settled;
  try {
    const env = openEnvelope(def, raw.data);
    await handler({
      id: raw.id,
      queue: def.name,
      tenantId: env.tenantId,
      userId: env.userId,
      traceparent: env.traceparent,
      payload: env.payload,
      retryCount: raw.retryCount,
      signal: raw.signal,
    });
    settled = { outcome: 'completed' };
  } catch (error) {
    settled = { outcome: error instanceof PermanentJobError ? 'deadletter' : 'failed', error };
  }
  observer?.onJobSettled({
    queue: def.name,
    outcome: settled.outcome,
    durationMs: performance.now() - started,
    ...(settled.error !== undefined && { error: settled.error }),
  });
  return settled;
}

/** Serializable failure detail stored on the job. */
export function errorOutput(error: unknown): { name: string; message: string; code?: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, message: error.message, ...(typeof code === 'string' && { code }) };
  }
  return { name: 'Error', message: String(error) };
}
