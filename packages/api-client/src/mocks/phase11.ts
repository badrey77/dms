import { http, HttpResponse, type HttpHandler } from 'msw';
import type { Annotation, PageText, RedactionRun, RedactionState, RenditionVariant, TextMatch } from '../generated/model';
import { problem, storage } from './common';
import { aclDenied, docCtx, type DocCtx } from './phase1';
import { annotationsOf } from './phase6';
import { mockPageLines, mockPageText } from './pdf';
import { addActivity, contentRevision, newId, type MockWorld } from './world';

/**
 * Phase 11 mock routes (docs/planning/phase11-interfaces.md): redaction runs (apply, list), find text, the renditions list with its
 * `variants` and `redaction` state, and the serving rules (`409 REDACTION_PENDING`, `?original=true` needs VIEW_UNREDACTED, the text of a
 * redacted copy without the marked words). Registered first. A run goes `requested` (0.4 s), `running`, then `completed` after 1.2 s,
 * or `failed` / stays `running` with the knob `dms.mock.redaction = 'fail' | 'hang'` (localStorage). Marks of a completed run become `applied`.
 */

interface MockRun {
  run: RedactionRun;
  /** The marks frozen by the request; all marks of the version are burned. */
  markIds: string[];
}

const runsByWorld = new WeakMap<MockWorld, Map<string, MockRun[]>>();
const runsOf = (world: MockWorld, key: string): MockRun[] => {
  let all = runsByWorld.get(world);
  if (!all) runsByWorld.set(world, (all = new Map()));
  let list = all.get(key);
  if (!list) all.set(key, (list = []));
  return list;
};
const keyOf = (documentId: string, versionNo: number) => `${documentId}:${versionNo}`;
const iso = () => new Date().toISOString();

const REQUESTED_MS = 400;
const DONE_MS = 1200;

/** Moves the open runs of a version on with the clock. */
function settle(world: MockWorld, documentId: string, versionNo: number): MockRun[] {
  const list = runsOf(world, keyOf(documentId, versionNo));
  const mode = storage().getItem('dms.mock.redaction');
  for (const r of list) {
    if (r.run.status !== 'requested' && r.run.status !== 'running') continue;
    const age = Date.now() - Date.parse(r.run.requestedAt);
    if (age >= REQUESTED_MS && r.run.status === 'requested') {
      r.run.status = 'running';
      r.run.startedAt = iso();
    }
    if (age < DONE_MS || mode === 'hang') continue;
    r.run.completedAt = iso();
    if (mode === 'fail') {
      r.run.status = 'failed';
      r.run.error = { code: 'REDACTION_FAILED', message: 'The sidecar could not burn the pages.' };
    } else {
      r.run.status = 'completed';
      for (const a of annotationsOf(world).values()) if (a.documentId === documentId && a.versionNo === versionNo && a.type === 'redaction') a.status = 'applied';
    }
  }
  return list;
}

const newestFirst = (list: MockRun[]) => [...list].sort((a, b) => b.run.revision - a.run.revision);
const completed = (list: MockRun[]) => newestFirst(list).find((r) => r.run.status === 'completed');
const active = (list: MockRun[]) => list.find((r) => r.run.status === 'requested' || r.run.status === 'running');

function stateOf(c: DocCtx, versionNo: number): { redaction: RedactionState; variants: RenditionVariant[]; viewer: boolean } {
  const list = settle(c.world, c.md.doc.id, versionNo);
  const done = completed(list);
  const open = active(list);
  // Knob for tests and e2e: `dms.mock.noUnredacted=1` plays a caller without VIEW_UNREDACTED (bob, a Reader).
  const viewer = c.rights.includes('viewUnredacted') && storage().getItem('dms.mock.noUnredacted') !== '1';
  const redaction: RedactionState = {
    state: done ? 'applied' : open ? 'pending' : 'none',
    revision: done?.run.revision ?? null,
    canViewUnredacted: viewer,
    activeRun: open ? { id: open.run.id, revision: open.run.revision, status: open.run.status as 'requested' | 'running' } : null,
  };
  const variants: RenditionVariant[] = [];
  if (viewer) variants.push({ kind: 'original', revision: null, createdAt: null });
  if (done) variants.push({ kind: 'redacted', revision: done.run.revision, createdAt: done.run.completedAt });
  return { redaction, variants, viewer };
}

const versionOf = (request: Request, c: DocCtx) => Number(new URL(request.url).searchParams.get('version')) || c.md.doc.currentVersion?.versionNo || 1;

/** What a content route answers for the caller before it serves anything: 400 / 403 / 409, or null (serve). */
function servingProblem(request: Request, id: unknown): Response | null {
  const c = docCtx(request, id, 'readContent');
  if (c instanceof Response) return null; // let the real handler answer
  const q = new URL(request.url).searchParams;
  const original = q.get('original') === 'true';
  if (original && q.get('redacted') === 'true') return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'original and redacted are exclusive.');
  const { redaction, viewer } = stateOf(c, versionOf(request, c));
  if (original && !viewer && redaction.state !== 'none') return aclDenied();
  if (!viewer && redaction.state === 'pending') return problem(409, 'REDACTION_PENDING', 'Redaction in progress', 'The redacted copy is not ready yet.');
  return null;
}

const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** Boxes (page fractions) of the words in [start, end) of a page text, one box per text line. */
function boxesOf(text: PageText, start: number, end: number): TextMatch['boxes'] {
  const lines = new Map<number, { x0: number; x1: number; y: number; h: number }>();
  const re = /\S+/g;
  let i = 0;
  for (let m = re.exec(text.text); m; m = re.exec(text.text), i++) {
    const w = text.words[i];
    if (!w || m.index + m[0].length <= start || m.index >= end) continue;
    const l = lines.get(w.y) ?? { x0: w.x, x1: w.x + w.w, y: w.y, h: w.h };
    l.x0 = Math.min(l.x0, w.x);
    l.x1 = Math.max(l.x1, w.x + w.w);
    lines.set(w.y, l);
  }
  return [...lines.values()].map((l) => ({ x: l.x0, y: l.y, w: l.x1 - l.x0, h: l.h }));
}

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The page text a caller reads: without the words under the applied marks when it gets the redacted copy. */
function visibleText(c: DocCtx, versionNo: number, page: number, redacted: boolean): PageText {
  const n = c.md.doc.currentVersion?.pageCount ?? 1;
  const text = mockPageText(mockPageLines(c.md.doc.name, page, n, contentRevision(c.md, versionNo)), page);
  if (!redacted) return text;
  const marks = [...annotationsOf(c.world).values()].filter((a) => a.documentId === c.md.doc.id && a.versionNo === versionNo && a.type === 'redaction' && a.status === 'applied' && a.page === page);
  if (marks.length === 0) return text;
  const hidden = text.words.map((w) => marks.some((a) => overlaps(w, a.geometry)));
  const kept = text.words.filter((_, i) => !hidden[i]);
  return { ...text, words: kept, text: kept.map((w) => w.t).join(' ') };
}

export const phase11Handlers: HttpHandler[] = [
  http.get('*/api/v1/documents/:id/renditions', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const { redaction, variants } = stateOf(c, versionOf(request, c));
    return HttpResponse.json({ items: [], variants, redaction });
  }),

  http.get('*/api/v1/documents/:id/versions/:n/redactions', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const versionNo = Number(params.n);
    const items = newestFirst(settle(c.world, c.md.doc.id, versionNo)).map((r) => r.run);
    return HttpResponse.json({ items, versionNo });
  }),

  http.post('*/api/v1/documents/:id/versions/:n/redactions/apply', async ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    if (!c.rights.includes('redact')) return aclDenied();
    const versionNo = Number(params.n);
    const body = (await request.json().catch(() => null)) as { reason?: string } | null;
    const reason = body?.reason?.trim() ?? '';
    if (reason.length < 1 || reason.length > 500) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'reason: 1 to 500 characters.');
    const list = settle(c.world, c.md.doc.id, versionNo);
    if (active(list)) return problem(409, 'REDACTION_IN_PROGRESS', 'A redaction is already in progress');
    const marks = [...annotationsOf(c.world).values()].filter((a: Annotation) => a.documentId === c.md.doc.id && a.versionNo === versionNo && a.type === 'redaction' && a.status === 'pending');
    if (marks.length === 0) return problem(422, 'NO_PENDING_REDACTIONS', 'No pending redaction marks');
    const revision = list.length + 1;
    const run: RedactionRun = {
      id: newId(c.world),
      documentId: c.md.doc.id,
      versionNo,
      revision,
      status: 'requested',
      reason,
      markCount: marks.length,
      requestedBy: { id: c.user.id, displayName: c.user.displayName, email: c.user.email },
      requestedAt: iso(),
      startedAt: null,
      completedAt: null,
      error: null,
    };
    list.push({ run, markIds: marks.map((a) => a.id) });
    addActivity(c.world, c.md, 'redaction.requested', c.user, versionNo, { revision });
    return HttpResponse.json({ operationId: run.id, revision, status: 'requested', markCount: marks.length }, { status: 202 });
  }),

  http.get('*/api/v1/documents/:id/versions/:n/text/find', ({ request, params }) => {
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') ?? '').trim();
    if (q.length < 2 || q.length > 200) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'q: 2 to 200 characters.');
    const versionNo = Number(params.n);
    const { redaction, viewer } = stateOf(c, versionNo);
    if (!viewer && redaction.state === 'pending') return problem(409, 'REDACTION_PENDING', 'Redaction in progress');
    const redacted = !viewer && redaction.state === 'applied';
    const tokens = norm(q).split(/[^a-z0-9]+/).filter(Boolean);
    const matches: TextMatch[] = [];
    if (tokens.length > 0) {
      const re = new RegExp(`(?<![a-z0-9])${tokens.join('[^a-z0-9]+')}(?![a-z0-9])`, 'g');
      const pages = c.md.doc.currentVersion?.pageCount ?? 1;
      const only = Number(url.searchParams.get('page')) || null;
      for (let page = 1; page <= pages; page++) {
        if (only && page !== only) continue;
        const text = visibleText(c, versionNo, page, redacted);
        // Same length as the original so offsets map to words: NFD removal would shift them, so only lower-case here.
        const hay = text.text.toLowerCase();
        for (let m = re.exec(hay); m; m = re.exec(hay)) {
          const boxes = boxesOf(text, m.index, m.index + m[0].length);
          if (boxes.length) matches.push({ page, text: text.text.slice(m.index, m.index + m[0].length), boxes });
        }
      }
    }
    return HttpResponse.json({ versionNo, query: q, matches, truncated: false });
  }),

  /* serving rules for callers without VIEW_UNREDACTED */
  http.get('*/api/v1/documents/:id/pages/:n/text', ({ request, params }) => {
    const bad = servingProblem(request, params.id);
    if (bad) return bad;
    const c = docCtx(request, params.id, 'readContent');
    if (c instanceof Response) return undefined;
    const versionNo = versionOf(request, c);
    const { redaction, viewer } = stateOf(c, versionNo);
    const wantRedacted = new URL(request.url).searchParams.get('redacted') === 'true' || (!viewer && redaction.state === 'applied');
    if (!wantRedacted || redaction.state !== 'applied') return undefined;
    const n = Number(params.n);
    return HttpResponse.json(visibleText(c, versionNo, n, true), { headers: { 'Cache-Control': 'private, no-cache' } });
  }),
  http.get('*/api/v1/documents/:id/content', ({ request, params }) => servingProblem(request, params.id) ?? undefined),
  http.get('*/api/v1/documents/:id/thumbnail', ({ request, params }) => servingProblem(request, params.id) ?? undefined),
  http.get('*/api/v1/documents/:id/pages/:n', ({ request, params }) => servingProblem(request, params.id) ?? undefined),
  http.get('*/api/v1/documents/:id/renditions/:kind', ({ request, params }) => servingProblem(request, params.id) ?? undefined),
];
