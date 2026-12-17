import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  ClassificationCandidate,
  ClassificationRules,
  ExtractedValue,
  PageText,
  ReviewCaptureRequest,
  ReviewDraftRequest,
  ReviewItem,
  ReviewItemPage,
  ReviewReason,
  RuleSet,
  RuleTestRequest,
  RuleTestResult,
  Template,
  TemplateField,
  UserSummary,
  ValueBox,
} from '../generated/model';
import { problem } from './common';
import { MOCK_IDS, permissionsOf } from './identity';
import { ctx, type Ctx } from './phase1';
import { addActivity, createDoc, newId, type MockWorld } from './world';

/**
 * Phase 9 mock endpoints (UI stream): the review queue (`/review-items`: list with `count`, get, claim / release with a 15 minute lease,
 * draft, reclassify, capture, submit, reject) and the classification admin routes. Contract: docs/planning/phase9-interfaces.md.
 * The demo seed (`dms.mock.sample=phase9`) holds an invoice with a faint vendor (62%) waiting for ivan and one claimed by Maria.
 */

const LEASE_MS = 15 * 60_000;
const iso = (ms = Date.now()) => new Date(ms).toISOString();

/* ------------------------------------------------------------------ the mock invoice page */

interface InvoiceSpec {
  vendor: string;
  vendorConfidence: number;
  invoiceNo: string;
  date: string;
  amount: string;
}
const INVOICES: Record<string, InvoiceSpec> = {
  'invoice-acme-faint.png': { vendor: 'Acme SA', vendorConfidence: 0.62, invoiceNo: 'INV-5821', date: '2026-12-02', amount: '1250,00' },
  'invoice-globex-0003.png': { vendor: 'Globex Ltd', vendorConfidence: 0.9, invoiceNo: 'INV-5822', date: '2026-12-03', amount: '980,00' },
};

type Word = NonNullable<PageText['words']>[number];

/** The OCR words of a mock invoice page (fractions of the 850 x 1100 page; labels, then values). */
function invoiceWords(spec: InvoiceSpec): Word[] {
  const out: Word[] = [];
  const line = (y: number, parts: Array<[string, number, number, number]>) =>
    parts.forEach(([t, x, w, c]) => out.push({ t, x, y, w, h: 0.028, c, d: 'ltr' }));
  line(0.1, [['INVOICE', 0.1, 0.2, 0.99]]);
  const v = spec.vendor.split(' ');
  line(0.2, [
    ['Vendor:', 0.1, 0.12, 0.97],
    ...v.map((t, i): [string, number, number, number] => [t, 0.25 + i * 0.1, 0.02 + t.length * 0.017, spec.vendorConfidence]),
  ]);
  line(0.27, [
    ['Invoice', 0.1, 0.1, 0.97],
    ['no:', 0.21, 0.05, 0.97],
    [spec.invoiceNo, 0.28, 0.16, 0.96],
  ]);
  line(0.34, [
    ['Date:', 0.1, 0.08, 0.98],
    [spec.date, 0.2, 0.17, 0.95],
  ]);
  line(0.41, [
    ['Total:', 0.1, 0.1, 0.98],
    [spec.amount, 0.22, 0.15, 0.94],
    ['EUR', 0.38, 0.07, 0.98],
  ]);
  return out;
}

const esc = (s: string) => s.replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

function invoiceSvg(words: Word[], size: string): string {
  const [w, h] = size === 'thumb' ? [198, 256] : size === 'zoom' ? [1700, 2200] : [850, 1100];
  const texts = words
    .map((x) => {
      const fs = Math.round(x.h * h * 0.85);
      return `<text x="${(x.x * w).toFixed(1)}" y="${((x.y + x.h * 0.8) * h).toFixed(1)}" font-family="sans-serif" font-size="${fs}" textLength="${(x.w * w).toFixed(1)}" lengthAdjust="spacingAndGlyphs" fill="${(x.c ?? 1) < 0.8 ? '#8a8f98' : '#1d2430'}">${esc(x.t)}</text>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#ffffff"/>${texts}</svg>`;
}

const boxOf = (words: Word[], texts: string[]): ValueBox | null => {
  const hit = words.filter((x) => texts.includes(x.t));
  if (hit.length === 0) return null;
  const x0 = Math.min(...hit.map((x) => x.x));
  const y0 = Math.min(...hit.map((x) => x.y));
  const x1 = Math.max(...hit.map((x) => x.x + x.w));
  const y1 = Math.max(...hit.map((x) => x.y + x.h));
  return { page: 1, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

/* ------------------------------------------------------------------ seed */

const ruleSetOf = (t: Template): RuleSet => ({
  templateId: t.id,
  key: t.key,
  name: t.name,
  status: t.status,
  classificationRules: t.classificationRules ?? null,
  extractionHints: t.extractionHints ?? null,
});

/** Demo seed on top of Phase 8: Invoice rules and hints, ivan as indexer, two invoices in review (one claimed by Maria). */
export function seedReviewDemo(world: MockWorld) {
  const ivan = world.dir.users.find((u) => u.username === 'ivan');
  if (ivan && !ivan.roles.includes(MOCK_IDS.roleIndexer)) ivan.roles.push(MOCK_IDS.roleIndexer);
  const template = [...world.templates!.values()].find((t) => t.key === 'invoice')!;
  template.classificationRules = {
    threshold: 0.8,
    keywords: [
      { pattern: 'invoice', kind: 'keyword', weight: 2 },
      { pattern: 'total', kind: 'keyword', weight: 1 },
      { pattern: 'INV-\\d+', kind: 'regex', weight: 2 },
    ],
    sources: [],
    barcodes: [],
  };
  template.extractionHints = { minConfidence: 0.8, duplicateKey: ['vendor', 'invoice_no'] };
  const hints: Record<string, TemplateField['extractionHints']> = {
    invoice_no: { anchor: { text: 'Invoice no:', position: 'right', maxWords: 1 } },
    vendor: { anchor: { text: 'Vendor:', position: 'right', maxWords: 3 } },
    amount: { anchor: { text: 'Total:', position: 'right', maxWords: 1 }, currency: 'EUR' },
    date: { regex: { pattern: '\\d{4}-\\d{2}-\\d{2}', group: 0 } },
  };
  for (const f of template.fields) f.extractionHints = hints[f.key] ?? null;

  const folder = [...world.folders.values()].find((f) => f.path === '/Finance/Invoices 2026') ?? [...world.folders.values()][0]!;
  const alice = world.dir.users[0]!.user;
  const maria = world.dir.users.find((u) => u.username === 'maria')?.user ?? alice;
  const at = Date.parse('2026-12-09T09:00:00.000Z');
  world.reviews = new Map();
  for (const [name, spec] of Object.entries(INVOICES)) {
    const md = createDoc(world, { folderId: folder.id, name, contentType: 'image/png', createdBy: alice, createdAtMs: at, pageCount: 1, status: 'review' });
    const words = invoiceWords(spec);
    const val = (value: unknown, texts: string[], confidence: number, raw: string): ExtractedValue => ({
      value,
      raw,
      confidence,
      source: 'extraction',
      bbox: boxOf(words, texts),
    });
    const claimed = name.includes('globex');
    const reasons: ReviewReason[] = claimed
      ? [{ code: 'LOW_CLASSIFICATION', message: 'No template reached the threshold', confidence: 0.66, threshold: 0.8 }]
      : [{ code: 'LOW_CONFIDENCE', field: 'vendor', confidence: spec.vendorConfidence, threshold: 0.8, message: 'Low confidence' }];
    const candidate: ClassificationCandidate = {
      templateId: template.id,
      key: template.key,
      name: template.name,
      confidence: claimed ? 0.66 : 0.93,
      threshold: 0.8,
      matches: [{ kind: 'keyword', rule: 'invoice', weight: 2 }],
    };
    const id = newId(world);
    world.reviews.set(id, {
      id,
      jobId: newId(world),
      documentId: md.doc.id,
      documentName: name,
      folderId: folder.id,
      versionId: md.doc.currentVersion?.id ?? null,
      pageCount: 1,
      status: claimed ? 'claimed' : 'open',
      reasons,
      classification: { confidence: candidate.confidence, candidates: [candidate] },
      templateId: claimed ? null : template.id,
      proposed: claimed
        ? {}
        : {
            invoice_no: val(spec.invoiceNo, [spec.invoiceNo], 0.96, spec.invoiceNo),
            vendor: val(spec.vendor.replace('SA', '5A'), spec.vendor.split(' '), spec.vendorConfidence, spec.vendor),
            amount: val({ amount: Number(spec.amount.replace(',', '.')), currency: 'EUR' }, [spec.amount], 0.94, spec.amount),
            date: val(spec.date, [spec.date], 0.95, spec.date),
          },
      draft: null,
      claimedBy: claimed ? { id: maria.id, displayName: maria.displayName } : null,
      claimedByMe: false,
      leaseUntil: claimed ? iso(Date.now() + LEASE_MS) : null,
      rowVersion: 1,
      createdAt: iso(at),
      resolvedAt: null,
    } as ReviewItem);
    addActivity(world, md, 'document.review_requested', alice, 1);
  }
}

/* ------------------------------------------------------------------ helpers */

const notFound = () => problem(404, 'NOT_FOUND', 'Review item not found', 'The item does not exist or you cannot see it.');

/** `review.process` (else 404, like the real API); returns the context. */
function reviewer(request: Request): Ctx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  return permissionsOf(c.world.dir, c.me).includes('review.process') ? c : notFound();
}

const expired = (it: ReviewItem) => it.status === 'claimed' && !!it.leaseUntil && Date.parse(it.leaseUntil) < Date.now();

/** The item as the caller sees it (an expired lease counts as open; `claimedByMe` is personal). */
function view(it: ReviewItem, me: UserSummary): ReviewItem {
  if (expired(it)) {
    it.status = 'open';
    it.claimedBy = null;
    it.leaseUntil = null;
  }
  return { ...it, claimedByMe: it.status === 'claimed' && it.claimedBy?.id === me.id };
}

function find(c: Ctx, id: unknown): ReviewItem | null {
  const it = c.world.reviews?.get(String(id));
  if (!it) return null;
  view(it, c.me.user);
  return it;
}

const closed = () => problem(409, 'REVIEW_CLOSED', 'This review item is closed');
const lost = (it: ReviewItem) =>
  problem(409, it.status === 'claimed' ? 'REVIEW_CLAIMED' : 'REVIEW_NOT_CLAIMED', it.status === 'claimed' ? 'Claimed by someone else' : 'Claim the item first', 'Another reviewer holds this item, or your lease ended.');

function renew(it: ReviewItem) {
  it.leaseUntil = iso(Date.now() + LEASE_MS);
  it.rowVersion += 1;
}

/** Common precondition of the editing routes: open item, claimed by the caller. */
function mine(it: ReviewItem, me: UserSummary): Response | null {
  if (it.status === 'resolved' || it.status === 'rejected') return closed();
  if (it.status !== 'claimed' || it.claimedBy?.id !== me.id) return lost(it);
  return null;
}

const words = (c: Ctx, it: ReviewItem): Word[] => {
  const spec = INVOICES[it.documentName];
  void c;
  return spec ? invoiceWords(spec) : [];
};

function capturedValue(field: TemplateField | undefined, found: Word[], box: ValueBox | null): ExtractedValue | null {
  if (found.length === 0) return null;
  const raw = found.map((w) => w.t).join(' ');
  const conf = Math.min(...found.map((w) => w.c ?? 1));
  let value: unknown = raw;
  if (field?.type === 'money' || field?.type === 'number') {
    const n = Number(raw.replace(/[^\d,.-]/g, '').replace(',', '.'));
    value = !Number.isFinite(n) ? null : field.type === 'money' ? { amount: n, currency: 'EUR' } : n;
  } else if (field?.type === 'date') {
    value = /\d{4}-\d{2}-\d{2}/.exec(raw)?.[0] ?? null;
  }
  return { value, raw, confidence: conf, source: 'review', bbox: box };
}

const templateOf = (world: MockWorld, id: string | null | undefined) => (id ? world.templates?.get(id) : undefined);

/* ------------------------------------------------------------------ handlers */

export const phase9Handlers: HttpHandler[] = [
  /* review documents: page image and OCR words that match the proposed boxes */
  http.get('*/api/v1/documents/:id/pages/:n/text', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return undefined;
    const it = [...(c.world.reviews?.values() ?? [])].find((x) => x.documentId === String(params.id));
    const spec = it && INVOICES[it.documentName];
    if (!it || !spec || Number(params.n) !== 1) return undefined;
    const ws = invoiceWords(spec);
    const body: PageText = { pageNo: 1, text: ws.map((w) => w.t).join(' '), words: ws, confidence: 0.9, source: 'ocr', truncated: false, dir: 'ltr', language: 'eng' };
    return HttpResponse.json(body);
  }),
  http.get('*/api/v1/documents/:id/pages/:n', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return undefined;
    const it = [...(c.world.reviews?.values() ?? [])].find((x) => x.documentId === String(params.id));
    const spec = it && INVOICES[it.documentName];
    if (!spec || Number(params.n) !== 1) return undefined;
    const size = new URL(request.url).searchParams.get('size') ?? 'view';
    return new HttpResponse(invoiceSvg(invoiceWords(spec), size), { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=300' } });
  }),

  http.get('*/api/v1/review-items', ({ request }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const q = new URL(request.url).searchParams;
    const status = q.get('status') ?? 'active';
    const all = [...(c.world.reviews?.values() ?? [])].map((it) => view(it, c.me.user));
    const active = all.filter((it) => it.status === 'open' || it.status === 'claimed');
    const items = all
      .filter((it) => (status === 'all' ? true : status === 'active' ? it.status === 'open' || it.status === 'claimed' : it.status === status))
      .filter((it) => !q.get('templateId') || it.templateId === q.get('templateId') || it.classification.candidates.some((x) => x.templateId === q.get('templateId')))
      .filter((it) => !q.get('reason') || it.reasons.some((r) => r.code === q.get('reason')))
      .filter((it) => !q.get('folderId') || it.folderId === q.get('folderId'))
      .filter((it) => {
        const k = q.get('claimed');
        if (k === 'me') return it.claimedBy?.id === c.me.user.id;
        if (k === 'unclaimed') return it.status === 'open';
        if (k === 'others') return it.status === 'claimed' && it.claimedBy?.id !== c.me.user.id;
        return true;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((it) => view(it, c.me.user));
    const limit = Number(q.get('limit') ?? 50) || 50;
    const body: ReviewItemPage = { items: items.slice(0, limit), nextCursor: null, count: active.length };
    return HttpResponse.json(body);
  }),

  http.get('*/api/v1/review-items/:id', ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    return it ? HttpResponse.json(view(it, c.me.user)) : notFound();
  }),

  http.post('*/api/v1/review-items/:id/claim', ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    if (it.status === 'resolved' || it.status === 'rejected') return closed();
    if (it.status === 'claimed' && it.claimedBy?.id !== c.me.user.id) {
      return problem(409, 'REVIEW_CLAIMED', 'Claimed by someone else', `${it.claimedBy?.displayName ?? 'Another reviewer'} is working on this item.`);
    }
    it.status = 'claimed';
    it.claimedBy = { id: c.me.user.id, displayName: c.me.user.displayName };
    renew(it);
    return HttpResponse.json(view(it, c.me.user));
  }),

  http.post('*/api/v1/review-items/:id/release', ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    if (it.status === 'claimed' && it.claimedBy?.id === c.me.user.id) {
      it.status = 'open';
      it.claimedBy = null;
      it.leaseUntil = null;
      it.rowVersion += 1;
    }
    return HttpResponse.json(view(it, c.me.user));
  }),

  http.put('*/api/v1/review-items/:id', async ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    const err = mine(it, c.me.user);
    if (err) return err;
    const body = (await request.json()) as ReviewDraftRequest;
    const values: Record<string, ExtractedValue> = {};
    for (const [k, v] of Object.entries(body.values ?? {})) {
      values[k] = { value: v.value, raw: null, confidence: it.proposed[k]?.confidence ?? 1, source: 'review', bbox: v.bbox ?? null };
    }
    it.draft = { templateId: body.templateId ?? it.templateId ?? null, values } as ReviewItem['draft'];
    renew(it);
    return HttpResponse.json(view(it, c.me.user));
  }),

  http.post('*/api/v1/review-items/:id/reclassify', async ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    const err = mine(it, c.me.user);
    if (err) return err;
    const { templateId } = (await request.json()) as { templateId: string };
    const t = templateOf(c.world, templateId);
    if (!t) return problem(404, 'NOT_FOUND', 'Template not found');
    it.templateId = t.id;
    it.draft = null;
    const spec = INVOICES[it.documentName];
    const ws = spec ? invoiceWords(spec) : [];
    it.proposed = {};
    if (spec && t.key === 'invoice') {
      it.proposed = {
        invoice_no: { value: spec.invoiceNo, raw: spec.invoiceNo, confidence: 0.96, source: 'extraction', bbox: boxOf(ws, [spec.invoiceNo]) },
        vendor: { value: spec.vendor, raw: spec.vendor, confidence: 0.9, source: 'extraction', bbox: boxOf(ws, spec.vendor.split(' ')) },
        amount: { value: { amount: Number(spec.amount.replace(',', '.')), currency: 'EUR' }, raw: spec.amount, confidence: 0.94, source: 'extraction', bbox: boxOf(ws, [spec.amount]) },
        date: { value: spec.date, raw: spec.date, confidence: 0.95, source: 'extraction', bbox: boxOf(ws, [spec.date]) },
      };
    }
    it.reasons = it.reasons.filter((r) => r.code !== 'LOW_CLASSIFICATION');
    renew(it);
    return HttpResponse.json(view(it, c.me.user));
  }),

  http.post('*/api/v1/review-items/:id/capture', async ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    const err = mine(it, c.me.user);
    if (err) return err;
    const body = (await request.json()) as ReviewCaptureRequest;
    const ws = words(c, it);
    const found =
      body.w !== undefined && body.h !== undefined
        ? ws.filter((w) => w.x + w.w / 2 >= body.x && w.x + w.w / 2 <= body.x + body.w! && w.y + w.h / 2 >= body.y && w.y + w.h / 2 <= body.y + body.h!)
        : ws.filter((w) => body.x >= w.x - 0.005 && body.x <= w.x + w.w + 0.005 && body.y >= w.y - 0.005 && body.y <= w.y + w.h + 0.005).slice(0, 1);
    const box = found.length
      ? { page: body.page, x: Math.min(...found.map((w) => w.x)), y: Math.min(...found.map((w) => w.y)), w: Math.max(...found.map((w) => w.x + w.w)) - Math.min(...found.map((w) => w.x)), h: Math.max(...found.map((w) => w.h)) }
      : null;
    const field = templateOf(c.world, it.draft?.templateId ?? it.templateId)?.fields.find((f) => f.key === body.fieldKey);
    renew(it);
    return HttpResponse.json({ fieldKey: body.fieldKey, captured: capturedValue(field, found, box) });
  }),

  http.post('*/api/v1/review-items/:id/submit', async ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    const err = mine(it, c.me.user);
    if (err) return err;
    const body = ((await request.json().catch(() => ({}))) ?? {}) as { templateId?: string; values?: Record<string, { value: unknown }> };
    const t = templateOf(c.world, body.templateId ?? it.draft?.templateId ?? it.templateId);
    if (!t) return problem(400, 'METADATA_INVALID', 'Choose a template first', undefined, { errors: [{ path: 'templateId', message: 'A template is required' }] });
    const merged: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(it.proposed)) merged[k] = v.value;
    for (const [k, v] of Object.entries(it.draft?.values ?? {})) merged[k] = v.value;
    for (const [k, v] of Object.entries(body.values ?? {})) merged[k] = v.value;
    const errors = t.fields
      .filter((f) => !f.retired && f.required && (merged[f.key] === undefined || merged[f.key] === null || merged[f.key] === ''))
      .map((f) => ({ path: `values.${f.key}`, message: `${f.label} is required` }));
    if (errors.length) return problem(400, 'METADATA_INVALID', 'The values are not valid', 'Fill the required fields.', { errors });
    const md = c.world.documents.get(it.documentId);
    if (md) {
      md.doc.status = 'active';
      md.doc.template = { id: t.id, key: t.key, name: t.name, status: t.status };
      md.rowVersion += 1;
      c.world.metadata ??= new Map();
      c.world.metadata.set(md.doc.id, { templateId: t.id, values: merged as never, metadataVersion: 2, updatedAt: iso(), updatedBy: c.me.user });
      addActivity(c.world, md, 'document.metadata_updated', c.me.user, 1);
    }
    it.status = 'resolved';
    it.resolvedAt = iso();
    it.templateId = t.id;
    it.rowVersion += 1;
    return HttpResponse.json(view(it, c.me.user));
  }),

  http.post('*/api/v1/review-items/:id/reject', async ({ request, params }) => {
    const c = reviewer(request);
    if (c instanceof Response) return c;
    const it = find(c, params.id);
    if (!it) return notFound();
    const err = mine(it, c.me.user);
    if (err) return err;
    const body = (await request.json().catch(() => null)) as { reason?: string } | null;
    if (!body?.reason?.trim()) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', undefined, { errors: [{ path: 'reason', message: 'A reason is required' }] });
    const md = c.world.documents.get(it.documentId);
    if (md) {
      md.doc.status = 'failed';
      md.failureReason = 'REVIEW_REJECTED';
      md.rowVersion += 1;
    }
    it.status = 'rejected';
    it.resolvedAt = iso();
    it.rowVersion += 1;
    return HttpResponse.json(view(it, c.me.user));
  }),

  /* classification admin (admin.templates) */
  http.get('*/api/v1/admin/classification/rules', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!permissionsOf(c.world.dir, c.me).includes('admin.templates')) {
      return problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.templates permission.', { permission: 'admin.templates' });
    }
    const items = [...(c.world.templates?.values() ?? [])].filter((t) => t.classificationRules || t.extractionHints).map(ruleSetOf);
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.post('*/api/v1/admin/classification/test', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!permissionsOf(c.world.dir, c.me).includes('admin.templates')) {
      return problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.templates permission.', { permission: 'admin.templates' });
    }
    const body = (await request.json()) as RuleTestRequest;
    const md = c.world.documents.get(body.documentId);
    if (!md) return problem(404, 'NOT_FOUND', 'Document not found');
    const spec = INVOICES[md.doc.name];
    const text = (spec ? invoiceWords(spec).map((w) => w.t).join(' ') : md.doc.name).toLowerCase();
    const candidates: ClassificationCandidate[] = [...(c.world.templates?.values() ?? [])]
      .filter((t) => t.classificationRules && (!body.templateId || t.id === body.templateId))
      .map((t) => {
        const rules = t.classificationRules as ClassificationRules;
        const matches = (rules.keywords ?? []).flatMap((k) => {
          const hit = k.kind === 'regex' ? new RegExp(k.pattern, 'i').test(text) : text.includes(k.pattern.toLowerCase());
          return hit ? [{ kind: (k.kind ?? 'keyword') as 'keyword' | 'regex', rule: k.pattern, weight: k.weight ?? 1, page: 1 }] : [];
        });
        const total = (rules.keywords ?? []).reduce((s, k) => s + (k.weight ?? 1), 0) || 1;
        const matched = matches.reduce((s, m) => s + m.weight, 0);
        const confidence = Math.min(1, matched / (rules.target ?? total * 0.6));
        return { templateId: t.id, key: t.key, name: t.name, confidence: Math.round(confidence * 100) / 100, threshold: rules.threshold ?? 0.8, matches };
      })
      .sort((a, b) => b.confidence - a.confidence);
    const best = candidates[0] && candidates[0].confidence >= candidates[0].threshold ? candidates[0] : null;
    const values: Record<string, ExtractedValue> | null =
      body.extract !== false && spec && best
        ? {
            invoice_no: { value: spec.invoiceNo, raw: spec.invoiceNo, confidence: 0.96, source: 'extraction', bbox: null },
            vendor: { value: spec.vendor, raw: spec.vendor, confidence: spec.vendorConfidence, source: 'extraction', bbox: null },
          }
        : null;
    const result = { documentId: body.documentId, candidates, best, templateId: best?.templateId ?? null, values } as RuleTestResult;
    return HttpResponse.json(result);
  }),
];
