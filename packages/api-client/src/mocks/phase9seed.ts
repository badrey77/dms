import type { ClassificationCandidate, ExtractedValue, PageText, ReviewItem, ReviewReason, RuleSet, Template, TemplateField, ValueBox } from '../generated/model';
import { MOCK_IDS } from './identity';
import { addActivity, createDoc, newId, type MockWorld } from './world';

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
export const INVOICES: Record<string, InvoiceSpec> = {
  'invoice-acme-faint.png': { vendor: 'Acme SA', vendorConfidence: 0.62, invoiceNo: 'INV-5821', date: '2026-12-02', amount: '1250,00' },
  'invoice-globex-0003.png': { vendor: 'Globex Ltd', vendorConfidence: 0.9, invoiceNo: 'INV-5822', date: '2026-12-03', amount: '980,00' },
};

export type Word = NonNullable<PageText['words']>[number];

/** The OCR words of a mock invoice page (fractions of the 850 x 1100 page; labels, then values). */
export function invoiceWords(spec: InvoiceSpec): Word[] {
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

export function invoiceSvg(words: Word[], size: string): string {
  const [w, h] = size === 'thumb' ? [198, 256] : size === 'zoom' ? [1700, 2200] : [850, 1100];
  const texts = words
    .map((x) => {
      const fs = Math.round(x.h * h * 0.85);
      return `<text x="${(x.x * w).toFixed(1)}" y="${((x.y + x.h * 0.8) * h).toFixed(1)}" font-family="sans-serif" font-size="${fs}" textLength="${(x.w * w).toFixed(1)}" lengthAdjust="spacingAndGlyphs" fill="${(x.c ?? 1) < 0.8 ? '#8a8f98' : '#1d2430'}">${esc(x.t)}</text>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#ffffff"/>${texts}</svg>`;
}

export const boxOf = (words: Word[], texts: string[]): ValueBox | null => {
  const hit = words.filter((x) => texts.includes(x.t));
  if (hit.length === 0) return null;
  const x0 = Math.min(...hit.map((x) => x.x));
  const y0 = Math.min(...hit.map((x) => x.y));
  const x1 = Math.max(...hit.map((x) => x.x + x.w));
  const y1 = Math.max(...hit.map((x) => x.y + x.h));
  return { page: 1, x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

/* ------------------------------------------------------------------ seed */

export const ruleSetOf = (t: Template): RuleSet => ({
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
      versionNo: md.doc.currentVersion?.versionNo ?? null,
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

