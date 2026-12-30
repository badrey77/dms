import { http, HttpResponse, type HttpHandler } from 'msw';
import type { BulkRetryRequest, BulkRetryResultOutput, IngestJob, IngestJobPage, PipelineStats } from '../generated/model';
import { problem, storage } from './common';
import { permissionsOf } from './identity';
import { ctx, type Ctx } from './phase1';
import { PIPELINE_STAGE_ORDER } from '../phase8/api';

/**
 * Phase 8 mock endpoints (UI stream): the admin pipeline routes (`/admin/jobs`, retry, cancel, bulk retry, `/admin/pipeline/stats`) and the
 * realtime stream `GET /me/stream` (it sends `ready` and stays open; tests push events through Playwright routes).
 * Contract: docs/planning/phase8-interfaces.md §4 and §8.
 */

const forbidden = () =>
  problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.pipeline permission.', { permission: 'admin.pipeline' });

function operatorCtx(request: Request): Ctx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  const perms = permissionsOf(c.world.dir, c.me);
  return perms.includes('admin.pipeline') || perms.includes('ingest.admin') ? c : forbidden();
}

const stageMs = () => Number(storage().getItem('dms.mock.stageMs') ?? 700) || 0;

/** Re-runs a failed job from `fromStage` (default: the failed stage). Earlier stage runs stay (their outputs are reused). */
function retryFrom(c: Ctx, job: IngestJob, fromStage: string | null): IngestJob | Response {
  const mj = c.world.jobs.get(job.id)!;
  if (job.status !== 'failed' || job.failure?.code === 'MALWARE') return problem(409, 'INGEST_NOT_RETRYABLE', 'This ingest job cannot be retried', 'Only a failed job can be retried; malware never.');
  const failedStage = job.failure?.stage ?? job.stage;
  const failedAt = failedStage ? job.stages.indexOf(failedStage) : 0;
  const from = fromStage ? job.stages.indexOf(fromStage as never) : failedAt;
  if (from < 0 || from > failedAt) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'fromStage must be a stage of the profile, up to the failed one.');
  job.runs = job.runs.filter((r) => job.stages.indexOf(r.stage) < from);
  mj.applied = from;
  mj.createdMs = Date.now() - from * stageMs();
  mj.failWith = null;
  job.status = 'queued';
  job.stage = job.stages[from] ?? null;
  job.failure = null;
  job.retryable = false;
  job.cancellable = true;
  job.completedAt = null;
  job.updatedAt = new Date().toISOString();
  return job;
}

export const phase8Handlers: HttpHandler[] = [
  http.get('*/api/v1/admin/jobs', ({ request }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    const q = new URL(request.url).searchParams;
    const status = q.get('status');
    const stage = q.get('stage');
    const code = q.get('code');
    const by = q.get('submittedBy');
    const items = [...c.world.jobs.values()]
      .map((mj) => mj.job)
      .filter((j) => (!status || j.status === status) && (!stage || j.stage === stage) && (!code || j.failure?.code === code) && (!by || j.submittedBy === by))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const body: IngestJobPage = { items: items.slice(0, Number(q.get('limit') ?? 50)), nextCursor: null };
    return HttpResponse.json(body);
  }),

  http.post('*/api/v1/admin/jobs/retry', async ({ request }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    const body = (await request.json()) as BulkRetryRequest;
    const out: BulkRetryResultOutput = { retried: [], skipped: [] };
    for (const id of body.ids) {
      const mj = c.world.jobs.get(id);
      if (!mj) out.skipped.push({ id, reason: 'not found' });
      else {
        const r = retryFrom(c, mj.job, body.fromStage ?? null);
        if (r instanceof Response) out.skipped.push({ id, reason: 'not retryable' });
        else out.retried.push(id);
      }
    }
    return HttpResponse.json(out);
  }),

  http.post('*/api/v1/admin/jobs/:id/retry', ({ request, params }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    if (!request.headers.get('Idempotency-Key')) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header required');
    const mj = c.world.jobs.get(String(params.id));
    if (!mj) return problem(404, 'NOT_FOUND', 'Ingest job not found');
    const r = retryFrom(c, mj.job, new URL(request.url).searchParams.get('fromStage'));
    return r instanceof Response ? r : HttpResponse.json(r, { status: 202 });
  }),

  http.post('*/api/v1/admin/jobs/:id/cancel', ({ request, params }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    const mj = c.world.jobs.get(String(params.id));
    if (!mj) return problem(404, 'NOT_FOUND', 'Ingest job not found');
    const { job } = mj;
    if (job.status === 'completed') return problem(409, 'INGEST_NOT_CANCELLABLE', 'This ingest job cannot be cancelled');
    job.status = 'cancelled';
    job.cancellable = false;
    job.retryable = false;
    job.updatedAt = new Date().toISOString();
    job.completedAt = job.updatedAt;
    return HttpResponse.json(job);
  }),

  http.get('*/api/v1/admin/pipeline/stats', ({ request }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    const jobs = [...c.world.jobs.values()].map((mj) => mj.job);
    const count = (s: IngestJob['status']) => jobs.filter((j) => j.status === s).length;
    const failed = jobs.filter((j) => j.status === 'failed');
    const codes = new Map<string, number>();
    for (const j of failed) codes.set(j.failure?.code ?? 'INTERNAL', (codes.get(j.failure?.code ?? 'INTERNAL') ?? 0) + 1);
    const stats: PipelineStats = {
      byStatus: { queued: count('queued'), running: count('running'), review: count('review'), completed: count('completed'), failed: count('failed'), cancelled: count('cancelled') },
      byStage: PIPELINE_STAGE_ORDER.map((stage) => ({
        stage,
        queued: jobs.filter((j) => j.status === 'queued' && j.stage === stage).length,
        running: jobs.filter((j) => j.status === 'running' && j.stage === stage).length,
        failed: failed.filter((j) => j.failure?.stage === stage).length,
        avgSeconds24h: stage === 'ocr' ? 18.4 : stage === 'normalize' ? 2.1 : null,
      })),
      failedByCode: [...codes].map(([code, n]) => ({ code, count: n })) as PipelineStats['failedByCode'],
      completedLastHour: count('completed'),
      failedLast24h: failed.length,
      oldestQueuedAt: null,
      ocrPagesThisMonth: 412,
      generatedAt: new Date().toISOString(),
    };
    return HttpResponse.json(stats);
  }),

  http.post('*/api/v1/admin/text/reextract', async ({ request }) => {
    const c = operatorCtx(request);
    if (c instanceof Response) return c;
    const body = (await request.json()) as { documentId?: string };
    if (body.documentId && !c.world.documents.has(body.documentId)) return problem(404, 'NOT_FOUND', 'Document not found');
    return HttpResponse.json({ jobId: crypto.randomUUID() }, { status: 202 });
  }),

  // Realtime (T8.01): `ready`, then silence. Tests that need an event fulfil this route themselves.
  http.get('*/api/v1/me/stream', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode('retry: 3000\n\nevent: ready\ndata: {"heartbeatSeconds":25}\n\n'));
        request.signal.addEventListener('abort', () => {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        });
      },
    });
    return new HttpResponse(body, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
  }),
];
