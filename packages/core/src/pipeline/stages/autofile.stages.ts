import { Inject, Injectable } from '@nestjs/common';
import { DEFAULT_CLASSIFY_THRESHOLD, newId, type ClassificationCandidate, type ExtractedValue, type ReviewReason } from '@dms/contracts';
import { ReviewUpdated, createEvent } from '@dms/contracts/events';
import type { Tx } from '@dms/db';
import { PIPE_AUDIT_PORT, PIPE_EVENTS_PORT, type PipeAuditPort, type PipeEventsPort } from '../../content/ports.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { AutoFileService, type TemplateBundle } from '../autofile/autofile.service.js';
import { BarcodeService } from '../barcode.service.js';
import { StageError } from '../errors.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';
import { documentFacts } from '../../repository/document-facts.js';

/** Output of `classify`: what `extract` and `validate` read back from the stage run. */
export interface ClassifyOutput {
  /** `classified` (confidence reached the threshold), `low` (some evidence, below the threshold: review) or `none` (no evidence). */
  status: 'classified' | 'low' | 'none';
  /** The template to use; null when `status` is not `classified`. */
  templateId: string | null;
  /** Best candidate whatever its confidence (the proposal shown in review). */
  bestTemplateId: string | null;
  confidence: number | null;
  threshold: number;
  source: 'rules' | 'manifest';
  candidates: ClassificationCandidate[];
  /** Barcodes decoded for the rules (T10.21); `extract` reuses them. */
  barcodes?: string[];
}

export interface ExtractOutput {
  templateId: string;
  values: Record<string, ExtractedValue>;
}

/** What `proposed` holds on a review item. */
export interface ProposedPayload {
  templateId: string | null;
  classification: { confidence: number | null; candidates: ClassificationCandidate[] };
  values: Record<string, ExtractedValue>;
}

async function lastOutput<T>(trx: Tx, jobId: string, stage: string): Promise<T | null> {
  const row = await trx
    .selectFrom('ingest_stage_run')
    .select('output')
    .where('job_id', '=', jobId)
    .where('stage', '=', stage)
    .where('status', '=', 'done')
    .orderBy('attempt', 'desc')
    .executeTakeFirst();
  return (row?.output ?? null) as T | null;
}

/**
 * `classify` (T9.20): template by manifest, source mapping (folder / origin), barcodes and keyword or regex scoring over the
 * page words. Skipped when no template has rules or the document already has a template.
 */
@Injectable()
export class ClassifyStage implements StageHandler {
  readonly stage = 'classify' as const;

  constructor(
    private readonly auto: AutoFileService,
    private readonly barcodeReader: BarcodeService,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { job } = ctx;
    if (!job.versionId || !job.documentId) throw new StageError('INTERNAL', 'classify before register');
    // An e-mail is a container: its rendered body lists the attachment names (an "invoice-….pdf" would make the message an invoice
    // with no invoice number, held in review). Its attachments are documents of their own and are classified on their own.
    if (job.source === 'email' && !job.options.link) return { skipped: true, output: { reason: 'an e-mail message is not classified (its attachments are)' } };
    const manifest = job.options.manifest;
    const prep = await ctx.tx(async (trx) => ({
      doc: await documentFacts(trx, job.documentId!),
      bundles: await this.auto.loadBundles(trx, { withRules: true }),
      pinned: manifest?.templateKey ? await this.auto.loadBundles(trx, { key: manifest.templateKey }) : [],
    }));
    if (prep.doc?.templateId) return { skipped: true, output: { reason: 'the document already has a template' } };
    if (prep.pinned[0]) {
      const out: ClassifyOutput = { status: 'classified', templateId: prep.pinned[0].id, bestTemplateId: prep.pinned[0].id, confidence: 1, threshold: DEFAULT_CLASSIFY_THRESHOLD, source: 'manifest', candidates: [] };
      return { output: { ...out } };
    }
    if (!prep.bundles.length) return { skipped: true, output: { reason: 'no template has classification rules' } };
    const pages = await this.auto.loadPages(ctx.tx, job.versionId);
    const barcodes = prep.bundles.some((b) => (b.rules?.barcodes.length ?? 0) > 0) ? await this.barcodeReader.decode(ctx) : [];
    const candidates = this.auto.classify(prep.bundles, { pages, folderId: job.targetFolderId, origin: job.source, barcodes });
    const best = candidates[0];
    const status: ClassifyOutput['status'] = !best ? 'none' : best.confidence >= best.threshold ? 'classified' : 'low';
    const out: ClassifyOutput = {
      status,
      templateId: status === 'classified' ? best!.templateId : null,
      bestTemplateId: best?.templateId ?? null,
      confidence: best?.confidence ?? null,
      threshold: best?.threshold ?? DEFAULT_CLASSIFY_THRESHOLD,
      source: 'rules',
      candidates: candidates.slice(0, 5),
      ...(barcodes.length > 0 && { barcodes }),
    };
    return { output: { ...out } };
  }
}

/** `extract` (T9.21): the fields of the proposed template from zones, anchors, regexes, barcodes and the manifest. */
@Injectable()
export class ExtractStage implements StageHandler {
  readonly stage = 'extract' as const;

  constructor(
    private readonly auto: AutoFileService,
    private readonly barcodeReader: BarcodeService,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { job } = ctx;
    if (!job.versionId) throw new StageError('INTERNAL', 'extract before register');
    const prep = await ctx.tx(async (trx) => {
      const cls = await lastOutput<ClassifyOutput>(trx, job.id, 'classify');
      const templateId = cls?.templateId ?? cls?.bestTemplateId ?? null;
      const bundle = templateId ? (await this.auto.loadBundles(trx, { id: templateId }))[0] : undefined;
      return { cls, bundle };
    });
    if (!prep.bundle || prep.cls?.status === 'none') return { skipped: true, output: { reason: 'no template to extract for' } };
    const pages = await this.auto.loadPages(ctx.tx, job.versionId);
    const manifest = (job.options.manifest?.values ?? {}) as Record<string, unknown>;
    const wantsBarcodes = prep.bundle.fields.some((f) => !f.retired && f.hints?.barcode !== undefined);
    const barcodes = wantsBarcodes ? (prep.cls?.barcodes ?? (await this.barcodeReader.decode(ctx))) : [];
    const values = this.auto.extract(prep.bundle, { pages, manifest, barcodes });
    const out: ExtractOutput = { templateId: prep.bundle.id, values };
    return { output: { ...out } };
  }
}

/**
 * `validate` (T9.22): types, required, confidence, classification, duplicates and lookups. Anything that fails goes to
 * review (an item with machine-readable reasons, the job waits); otherwise the metadata is written and the job goes on to
 * `file`. After a review submit (D-20) the same stage runs again with the reviewer's values: only required and invalid
 * values can send it back.
 */
@Injectable()
export class ValidateStage implements StageHandler {
  readonly stage = 'validate' as const;

  constructor(
    private readonly auto: AutoFileService,
    @Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
  ) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { job } = ctx;
    if (!job.documentId) throw new StageError('INTERNAL', 'validate before register');
    const documentId = job.documentId;
    const data = await ctx.tx(async (trx) => {
      const cls = await lastOutput<ClassifyOutput>(trx, job.id, 'classify');
      const ext = await lastOutput<ExtractOutput>(trx, job.id, 'extract');
      const item = await trx
        .selectFrom('review_item')
        .select(['id', 'status', 'template_id', 'decision', 'proposed'])
        .where('job_id', '=', job.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      const decision = item?.status === 'resolved' ? (item.decision as { templateId: string | null; values: Record<string, ExtractedValue>; resolvedBy?: string } | null) : null;
      const templateId = decision?.templateId ?? ext?.templateId ?? cls?.templateId ?? cls?.bestTemplateId ?? null;
      const bundle = templateId ? (await this.auto.loadBundles(trx, { id: templateId }))[0] : undefined;
      return { cls, ext, decision, bundle };
    });
    const { cls, ext, decision, bundle } = data;
    const hold = job.options.manifest?.hold === true && !decision;
    if (!bundle) {
      if (!hold && (!cls || cls.status === 'none')) return { skipped: true, output: { reason: 'the document was not classified' } };
      const reasons: ReviewReason[] = hold ? [{ code: 'MANUAL_HOLD' }] : [{ code: 'LOW_CLASSIFICATION', ...(cls?.confidence != null && { confidence: cls.confidence }), threshold: cls?.threshold ?? DEFAULT_CLASSIFY_THRESHOLD }];
      return this.toReview(ctx, documentId, null, reasons, cls, {});
    }
    const values = decision ? decision.values : (ext?.values ?? {});
    const reasons: ReviewReason[] = [];
    if (!decision) {
      if (hold) reasons.push({ code: 'MANUAL_HOLD' });
      if (cls?.status === 'low') reasons.push({ code: 'LOW_CLASSIFICATION', ...(cls.confidence != null && { confidence: cls.confidence }), threshold: cls.threshold, templateId: bundle.id });
    }
    reasons.push(...this.auto.reasons(bundle, values, { confirmed: decision !== null }));
    if (!decision && !reasons.some((r) => r.code === 'INVALID_VALUE' || r.code === 'REQUIRED_MISSING')) {
      const dups = await ctx.tx((trx) => this.auto.duplicates(trx, bundle, documentId, values));
      if (dups.length) reasons.push({ code: 'POSSIBLE_DUPLICATE', documentIds: dups, message: `Same ${bundle.hints.duplicateKey.join(' + ')} as another document` });
      reasons.push(...(await ctx.tx((trx) => this.auto.lookupFailures(trx, bundle, values))));
    }
    if (reasons.length) return this.toReview(ctx, documentId, bundle, reasons, cls, values);
    if (!this.core.applyCapturedMetadata) throw new StageError('INTERNAL', 'CoreIngestPort.applyCapturedMetadata is not bound');
    const apply = this.core.applyCapturedMetadata.bind(this.core);
    return {
      output: { templateId: bundle.id, via: decision ? 'review' : 'extraction', fields: Object.values(values).filter((v) => v.value !== null).length },
      commit: async (trx) => {
        await apply(trx, {
          ingestJobId: job.id,
          documentId,
          templateId: bundle.id,
          userId: decision?.resolvedBy ?? job.createdBy,
          via: decision ? 'review' : 'extraction',
          values: Object.entries(values)
            .filter(([, v]) => v.value !== null)
            .map(([fieldKey, v]) => ({ fieldKey, value: v.value, confidence: v.confidence, source: v.source === 'review' ? ('review' as const) : ('extraction' as const), bbox: v.bbox })),
        });
      },
    };
  }

  private toReview(
    ctx: StageContext,
    documentId: string,
    bundle: TemplateBundle | null,
    reasons: ReviewReason[],
    cls: ClassifyOutput | null,
    values: Record<string, ExtractedValue>,
  ): StageOutcome {
    const { job } = ctx;
    const proposed: ProposedPayload = {
      templateId: bundle?.id ?? null,
      classification: { confidence: cls?.confidence ?? null, candidates: cls?.candidates ?? [] },
      values,
    };
    return {
      hold: true,
      output: { review: true, reasons: reasons.map((r) => r.code), templateId: bundle?.id ?? null },
      commit: async (trx) => {
        const open = await trx.selectFrom('review_item').select('id').where('job_id', '=', job.id).where('status', 'in', ['open', 'claimed']).executeTakeFirst();
        if (open) return { reviewItemId: open.id };
        const doc = (await documentFacts(trx, documentId)) ?? { folderId: null };
        const id = newId();
        await trx
          .insertInto('review_item')
          .values({
            tenant_id: ctx.tenantId,
            id,
            job_id: job.id,
            document_id: documentId,
            version_id: job.versionId,
            folder_id: doc.folderId,
            template_id: bundle?.id ?? null,
            status: 'open',
            reasons: JSON.stringify(reasons),
            reason_codes: [...new Set(reasons.map((r) => r.code))],
            proposed: JSON.stringify(proposed),
          })
          .execute();
        await this.audit.record(trx, {
          action: 'review.created',
          actorId: null,
          resourceType: 'review_item',
          resourceId: id,
          documentId,
          details: { jobId: job.id, reasons, templateId: bundle?.id ?? null },
        });
        await this.events.emit(
          trx,
          createEvent(ReviewUpdated, {
            tenantId: ctx.tenantId,
            actor: { type: 'system', id: null, onBehalfOf: job.createdBy },
            aggregateId: id,
            documentId,
            payload: { reviewItemId: id, jobId: job.id, documentId, kind: 'created', status: 'open' },
          }),
        );
        return { reviewItemId: id };
      },
    };
  }
}
