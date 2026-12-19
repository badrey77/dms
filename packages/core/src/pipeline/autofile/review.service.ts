import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Principal } from '@dms/auth';
import {
  REVIEW_LEASE_MINUTES,
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  type ClassificationCandidate,
  type ExtractedValue,
  type IngestProfile,
  type ListReviewQuery,
  type ReviewCaptureRequest,
  type ReviewDraftRequest,
  type ReviewItem,
  type ReviewItemPage,
  type ReviewReason,
  type ReviewRejectRequest,
  type ReviewSubmitRequest,
} from '@dms/contracts';
import { IngestStageChanged, ReviewUpdated, createEvent } from '@dms/contracts/events';
import { sql, type Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { RequestContext } from '../../context/request-context.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, PIPE_EVENTS_PORT, type PipeAccessPort, type PipeAuditPort, type PipeEventsPort } from '../../content/ports.js';
import { PIPE_JOB_QUEUE } from '../../content/tokens.js';
import { TenantDb } from '../../platform/database.js';
import { AppError } from '../../platform/errors.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { STAGE_QUEUES } from '../queues.js';
import type { ProposedPayload } from '../stages/autofile.stages.js';
import { AutoFileService, type FieldBundle, type TemplateBundle } from './autofile.service.js';
import { documentFacts } from '../../repository/document-facts.js';

export const REVIEW_PERMISSION = 'review.process';

interface ReviewRow {
  id: string;
  job_id: string;
  document_id: string;
  version_id: string | null;
  folder_id: string | null;
  template_id: string | null;
  status: 'open' | 'claimed' | 'resolved' | 'rejected';
  reasons: unknown;
  proposed: unknown;
  draft: unknown;
  decision: unknown;
  claimed_by: string | null;
  lease_until: Date | null;
  resolved_at: Date | null;
  row_version: number;
  created_at: Date;
}

const ListCursor = z.object({ t: z.string(), id: z.uuid() });
type DraftPayload = { templateId?: string | null; values: Record<string, ExtractedValue> };

export interface ReviewResult {
  item: ReviewItem;
  etag: number;
}

/**
 * The review queue (D-20, T9.23). Items are created by `validate`; here reviewers list, claim (a 15 minute lease that every action
 * renews), save drafts, re-extract for another template, capture a value from the page, submit (the job resumes at `validate`
 * with the reviewer's values) or reject. Needs `review.process` and READ on the document; items of other workspaces do not exist.
 */
@Injectable()
export class ReviewService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_EVENTS_PORT) private readonly events: PipeEventsPort,
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort,
    private readonly auto: AutoFileService,
  ) {}

  // ---- reads ----

  async list(q: ListReviewQuery): Promise<ReviewItemPage> {
    const principal = await this.reviewer();
    const cursor = q.cursor ? decodeCursor(q.cursor, ListCursor) : null;
    return this.db.read(async (trx) => {
      const readable = (await this.access.readableAclIds?.(trx, principal)) ?? null;
      const base = () => {
        let b = trx
          .selectFrom('review_item as ri')
          .innerJoin('document as d', (j) => j.onRef('d.id', '=', 'ri.document_id').onRef('d.tenant_id', '=', 'ri.tenant_id'))
          .where('d.deleted_at', 'is', null);
        if (readable) b = b.where(sql<boolean>`d.acl_id = any(${sql.val(readable)}::uuid[])`);
        return b;
      };
      let sel = base();
      const active = sql<boolean>`ri.status in ('open', 'claimed')`;
      if (q.status === 'active') sel = sel.where(active);
      else if (q.status !== 'all') sel = sel.where('ri.status', '=', q.status);
      if (q.templateId) sel = sel.where('ri.template_id', '=', q.templateId);
      if (q.folderId) sel = sel.where('ri.folder_id', '=', q.folderId);
      if (q.reason) sel = sel.where(sql<boolean>`ri.reason_codes @> array[${q.reason}]::text[]`);
      const held = sql<boolean>`(ri.status = 'claimed' and ri.lease_until > now())`;
      if (q.claimed === 'me') sel = sel.where(sql<boolean>`${held} and ri.claimed_by = ${principal.userId}`);
      else if (q.claimed === 'others') sel = sel.where(sql<boolean>`${held} and ri.claimed_by <> ${principal.userId}`);
      else if (q.claimed === 'unclaimed') sel = sel.where(sql<boolean>`(ri.status = 'open' or (ri.status = 'claimed' and ri.lease_until <= now()))`);
      if (cursor) sel = sel.where(sql<boolean>`(ri.created_at, ri.id) > (${cursor.t}::timestamptz, ${cursor.id}::uuid)`);
      const rows = await sel
        .select(['ri.id'])
        .orderBy('ri.created_at')
        .orderBy('ri.id')
        .limit(q.limit + 1)
        .execute();
      const ids = rows.slice(0, q.limit).map((r) => r.id);
      const items = await Promise.all(ids.map((id) => this.dto(trx, id, principal.userId)));
      const last = items[items.length - 1];
      const countRow = await base().select((eb) => eb.fn.countAll<string>().as('n')).where(active).executeTakeFirstOrThrow();
      return {
        items: items.map((i) => i.item),
        nextCursor: rows.length > q.limit && last ? encodeCursor({ t: last.item.createdAt, id: last.item.id }) : null,
        count: Number(countRow.n),
      };
    });
  }

  async get(id: string): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.read(async (trx) => {
      const row = await this.load(trx, id, principal);
      return this.dto(trx, row.id, principal.userId);
    });
  }

  // ---- lease ----

  async claim(id: string): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      if (row.status === 'resolved' || row.status === 'rejected') throw new AppError('REVIEW_CLOSED', `The review item is ${row.status}`);
      if (this.heldByOther(row, principal.userId)) throw new AppError('REVIEW_CLAIMED', 'Another reviewer holds this item', { claimedBy: row.claimed_by, leaseUntil: row.lease_until?.toISOString() });
      const fresh = row.status !== 'claimed' || row.claimed_by !== principal.userId;
      await this.touch(trx, row.id, principal.userId, { claim: true });
      await this.record(trx, row, principal.userId, fresh ? 'review.claimed' : 'review.renewed', fresh ? 'claimed' : null, { leaseMinutes: REVIEW_LEASE_MINUTES });
      return this.dto(trx, row.id, principal.userId);
    });
  }

  async release(id: string): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      if (row.status === 'resolved' || row.status === 'rejected') throw new AppError('REVIEW_CLOSED', `The review item is ${row.status}`);
      if (this.heldByOther(row, principal.userId)) throw new AppError('REVIEW_CLAIMED', 'Another reviewer holds this item');
      if (row.status === 'claimed') {
        await trx
          .updateTable('review_item')
          .set({ status: 'open', claimed_by: null, claimed_at: null, lease_until: null, row_version: sql<number>`row_version + 1` })
          .where('id', '=', row.id)
          .execute();
        await this.record(trx, row, principal.userId, 'review.released', 'released', {});
      }
      return this.dto(trx, row.id, principal.userId);
    });
  }

  // ---- work ----

  /** `PUT /review-items/{id}`: the reviewer's work in progress (template and values). Renews the lease. */
  async saveDraft(id: string, ifMatch: string | undefined, body: ReviewDraftRequest): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      this.assertMine(row, principal.userId);
      if (ifMatch !== undefined && !ifMatchSatisfied(ifMatch, row.row_version)) throw new AppError('VERSION_CONFLICT', 'The review item changed since you loaded it', { currentRowVersion: row.row_version });
      const proposed = row.proposed as ProposedPayload;
      const prevDraft = row.draft as DraftPayload | null;
      const templateId = body.templateId !== undefined ? body.templateId : (prevDraft?.templateId ?? proposed.templateId);
      const bundle = templateId ? await this.bundle(trx, templateId) : null;
      const values: Record<string, ExtractedValue> = { ...(prevDraft?.values ?? {}) };
      for (const [key, v] of Object.entries(body.values)) values[key] = this.reviewerValue(bundle, key, v.value, v.bbox ?? null);
      await trx
        .updateTable('review_item')
        .set({ draft: JSON.stringify({ templateId, values } satisfies DraftPayload), row_version: sql<number>`row_version + 1` })
        .where('id', '=', row.id)
        .execute();
      await this.touch(trx, row.id, principal.userId, {});
      await this.record(trx, row, principal.userId, 'review.draft_saved', 'draft', { fields: Object.keys(body.values) });
      return this.dto(trx, row.id, principal.userId);
    });
  }

  /** `POST …/reclassify`: another template; the proposal is extracted again from the page words. */
  async reclassify(id: string, templateId: string): Promise<ReviewResult> {
    const principal = await this.reviewer();
    const row0 = await this.db.read((trx) => this.load(trx, id, principal));
    if (!row0.version_id) throw new AppError('INVALID_TRANSITION', 'The document has no version to read');
    const pages = await this.auto.loadPages((fn) => this.db.read(fn), row0.version_id);
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      this.assertMine(row, principal.userId);
      const bundle = await this.bundle(trx, templateId, true);
      const job = await trx.selectFrom('ingest_job').select('options').where('id', '=', row.job_id).executeTakeFirst();
      const manifest = ((job?.options as { manifest?: { values?: Record<string, unknown> } } | null)?.manifest?.values ?? {}) as Record<string, unknown>;
      const values = this.auto.extract(bundle, { pages, manifest, barcodes: [] });
      const old = row.proposed as ProposedPayload;
      const proposed: ProposedPayload = { templateId: bundle.id, classification: old.classification, values };
      const reasons: ReviewReason[] = this.auto.reasons(bundle, values, { confirmed: false });
      await trx
        .updateTable('review_item')
        .set({
          template_id: bundle.id,
          proposed: JSON.stringify(proposed),
          draft: null,
          reasons: JSON.stringify(reasons),
          reason_codes: [...new Set(reasons.map((r) => r.code))],
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', row.id)
        .execute();
      await this.touch(trx, row.id, principal.userId, {});
      await this.record(trx, row, principal.userId, 'review.reclassified', 'reclassified', { from: row.template_id, to: bundle.id });
      return this.dto(trx, row.id, principal.userId);
    });
  }

  /** `POST …/capture` (click-to-capture): the words under a point or inside a box as the value of a field. Nothing is saved. */
  async capture(id: string, body: ReviewCaptureRequest): Promise<{ fieldKey: string; captured: ExtractedValue | null }> {
    const principal = await this.reviewer();
    const prep = await this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      this.assertMine(row, principal.userId);
      const draft = row.draft as DraftPayload | null;
      const templateId = draft?.templateId !== undefined ? draft.templateId : row.template_id;
      if (!templateId) throw new AppError('VALIDATION_FAILED', 'Choose a template first', { errors: [{ path: 'templateId', message: 'No template' }] });
      const bundle = await this.bundle(trx, templateId);
      const field = bundle.fields.find((f) => f.key === body.fieldKey && !f.retired);
      if (!field) throw new AppError('VALIDATION_FAILED', `Unknown field "${body.fieldKey}"`, { errors: [{ path: 'fieldKey', message: 'Not a field of the template' }] });
      await this.touch(trx, row.id, principal.userId, {});
      return { versionId: row.version_id, field };
    });
    if (!prep.versionId) return { fieldKey: body.fieldKey, captured: null };
    const pages = await this.auto.loadPages((fn) => this.db.read(fn), prep.versionId, { only: body.page });
    const page = pages.find((p) => p.pageNo === body.page);
    return { fieldKey: body.fieldKey, captured: page ? this.auto.capture(prep.field, page, body) : null };
  }

  /** `POST …/submit`: the reviewer's values (draft, then these) are checked; the job resumes at `validate`. */
  async submit(id: string, body: ReviewSubmitRequest): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      this.assertMine(row, principal.userId);
      const proposed = row.proposed as ProposedPayload;
      const draft = row.draft as DraftPayload | null;
      const templateId = body.templateId ?? draft?.templateId ?? proposed.templateId;
      if (!templateId) throw new AppError('VALIDATION_FAILED', 'Choose a template before submitting', { errors: [{ path: 'templateId', message: 'A template is required' }] });
      const bundle = await this.bundle(trx, templateId, true);
      const known = new Set(bundle.fields.filter((f) => !f.retired).map((f) => f.key));
      const sameTemplate = templateId === proposed.templateId;
      const merged: Record<string, ExtractedValue> = {};
      for (const [k, v] of Object.entries(sameTemplate ? proposed.values : {})) if (known.has(k)) merged[k] = v;
      for (const [k, v] of Object.entries(draft && (draft.templateId ?? proposed.templateId) === templateId ? draft.values : {})) if (known.has(k)) merged[k] = v;
      for (const [k, v] of Object.entries(body.values ?? {})) merged[k] = this.reviewerValue(bundle, k, v.value, v.bbox ?? null);
      // The reviewer confirmed what is on screen: extracted values count as reviewed.
      const final: Record<string, ExtractedValue> = {};
      for (const [k, v] of Object.entries(merged)) final[k] = v.source === 'review' ? v : { ...v, source: 'review', confidence: 1 };
      const problems = this.auto.reasons(bundle, final, { confirmed: true });
      if (problems.length) {
        throw new AppError('METADATA_INVALID', `${problems.length} values need attention`, {
          errors: problems.map((p) => ({ path: `values.${p.field}`, field: p.field, code: p.code === 'REQUIRED_MISSING' ? 'required' : 'invalid', message: p.message ?? `${p.field} is not valid` })),
        });
      }
      const decision = { templateId, values: final, resolvedBy: principal.userId };
      await trx
        .updateTable('review_item')
        .set({
          status: 'resolved',
          decision: JSON.stringify(decision),
          resolved_by: principal.userId,
          resolved_at: new Date(),
          claimed_by: null,
          lease_until: null,
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', row.id)
        .execute();
      const job = await trx.selectFrom('ingest_job').select(['created_by', 'traceparent', 'profile']).where('id', '=', row.job_id).forUpdate().executeTakeFirstOrThrow();
      await trx.updateTable('ingest_job').set({ status: 'queued', stage: 'validate' }).where('id', '=', row.job_id).execute();
      await this.core.requestTransition(trx, { ingestJobId: row.job_id, documentId: row.document_id, to: 'processing', stage: 'validate' });
      const tenantId = await currentTenant(trx);
      await this.queue.send(
        STAGE_QUEUES.validate,
        { jobId: row.job_id, stage: 'validate' },
        { tenantId, userId: job.created_by, tx: trx, singletonKey: `${row.job_id}:validate:${row.id}`, ...(job.traceparent && { traceparent: job.traceparent }) },
      );
      const changed = Object.keys(final).filter((k) => JSON.stringify(final[k]?.value) !== JSON.stringify(proposed.values[k]?.value));
      await this.record(trx, row, principal.userId, 'review.submitted', 'resolved', { templateId, fields: Object.keys(final), changedFields: changed, reclassified: !sameTemplate });
      return this.dto(trx, row.id, principal.userId);
    });
  }

  /** `POST …/reject`: the job is cancelled and the document is marked failed (REVIEW_REJECTED); the original stays. */
  async reject(id: string, body: ReviewRejectRequest): Promise<ReviewResult> {
    const principal = await this.reviewer();
    return this.db.tx(async (trx) => {
      const row = await this.load(trx, id, principal, true);
      this.assertMine(row, principal.userId);
      await trx
        .updateTable('review_item')
        .set({
          status: 'rejected',
          decision: JSON.stringify({ reason: body.reason, rejectedBy: principal.userId }),
          resolved_by: principal.userId,
          resolved_at: new Date(),
          claimed_by: null,
          lease_until: null,
          row_version: sql<number>`row_version + 1`,
        })
        .where('id', '=', row.id)
        .execute();
      const job = await trx.selectFrom('ingest_job').select(['created_by', 'profile']).where('id', '=', row.job_id).forUpdate().executeTakeFirstOrThrow();
      await trx.updateTable('ingest_job').set({ status: 'cancelled', completed_at: new Date() }).where('id', '=', row.job_id).execute();
      await this.core.requestTransition(trx, { ingestJobId: row.job_id, documentId: row.document_id, to: 'failed', stage: 'validate', reason: 'REVIEW_REJECTED' });
      const tenantId = await currentTenant(trx);
      await this.events.emit(
        trx,
        createEvent(IngestStageChanged, {
          tenantId,
          actor: { type: 'user', id: principal.userId },
          aggregateId: row.job_id,
          documentId: row.document_id,
          payload: { jobId: row.job_id, profile: job.profile as IngestProfile, stage: 'validate', status: 'failed', documentId: row.document_id },
        }),
      );
      await this.record(trx, row, principal.userId, 'review.rejected', 'rejected', { reason: body.reason });
      return this.dto(trx, row.id, principal.userId);
    });
  }

  // ---- helpers ----

  private async reviewer() {
    const principal = this.ctx.requirePrincipal();
    if (!(await this.access.hasPermission(principal, REVIEW_PERMISSION))) {
      throw new AppError('PERMISSION_REQUIRED', `This needs the ${REVIEW_PERMISSION} permission`, { permission: REVIEW_PERMISSION });
    }
    return principal;
  }

  /** The row, after READ on its document (404 otherwise, like a missing item). */
  private async load(trx: Tx, id: string, principal: Principal, forUpdate = false): Promise<ReviewRow> {
    let q = trx.selectFrom('review_item').selectAll().where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const row = (await q.executeTakeFirst()) as ReviewRow | undefined;
    if (!row) throw new AppError('NOT_FOUND', 'Review item not found');
    // READ on the document through its ACL (the same rule the list applies); a closed item stays readable whatever the document's status became.
    const readable = await this.access.readableAclIds?.(trx, principal);
    if (readable) {
      const d = await documentFacts(trx, row.document_id);
      if (!d || !readable.includes(d.aclId)) throw new AppError('NOT_FOUND', 'Review item not found');
    }
    return row;
  }

  private heldByOther(row: ReviewRow, userId: string): boolean {
    return row.status === 'claimed' && row.claimed_by !== userId && row.lease_until !== null && row.lease_until.getTime() > Date.now();
  }

  /** Open items and claims by me that are still valid: the only state in which work is accepted. */
  private assertMine(row: ReviewRow, userId: string): void {
    if (row.status === 'resolved' || row.status === 'rejected') throw new AppError('REVIEW_CLOSED', `The review item is ${row.status}`);
    if (this.heldByOther(row, userId)) throw new AppError('REVIEW_CLAIMED', 'Another reviewer holds this item');
    if (row.status !== 'claimed' || row.claimed_by !== userId || !row.lease_until || row.lease_until.getTime() <= Date.now()) {
      throw new AppError('REVIEW_NOT_CLAIMED', 'Claim the review item first (your claim may have expired)');
    }
  }

  private async touch(trx: Tx, id: string, userId: string, opts: { claim?: boolean }): Promise<void> {
    await trx
      .updateTable('review_item')
      .set({
        lease_until: sql<Date>`now() + make_interval(mins => ${REVIEW_LEASE_MINUTES})`,
        ...(opts.claim && { status: 'claimed' as const, claimed_by: userId, claimed_at: sql<Date>`coalesce(claimed_at, now())`, row_version: sql<number>`row_version + 1` }),
      })
      .where('id', '=', id)
      .execute();
  }

  private async bundle(trx: Tx, templateId: string, mustBeActive = false): Promise<TemplateBundle> {
    const b = (await this.auto.loadBundles(trx, { id: templateId }))[0];
    if (!b || (mustBeActive && b.status !== 'active')) throw new AppError('VALIDATION_FAILED', 'Choose an active template', { errors: [{ path: 'templateId', message: 'Not an active template' }] });
    return b;
  }

  private reviewerValue(bundle: TemplateBundle | null, key: string, value: unknown, bbox: ExtractedValue['bbox']): ExtractedValue {
    const field = bundle?.fields.find((f) => f.key === key && !f.retired);
    if (!field) throw new AppError('VALIDATION_FAILED', `Unknown field "${key}"`, { errors: [{ path: `values.${key}`, message: 'Not a field of the template' }] });
    return this.auto.fromReviewer(field as FieldBundle, value, bbox);
  }

  private async record(trx: Tx, row: ReviewRow, userId: string, action: string, kind: 'claimed' | 'released' | 'draft' | 'reclassified' | 'resolved' | 'rejected' | null, details: Record<string, unknown>): Promise<void> {
    await this.audit.record(trx, { action, actorId: userId, resourceType: 'review_item', resourceId: row.id, documentId: row.document_id, details: { jobId: row.job_id, ...details } });
    if (!kind) return;
    const tenantId = await currentTenant(trx);
    const status = kind === 'claimed' ? 'claimed' : kind === 'resolved' ? 'resolved' : kind === 'rejected' ? 'rejected' : kind === 'released' ? 'open' : row.status === 'open' ? 'open' : 'claimed';
    await this.events.emit(
      trx,
      createEvent(ReviewUpdated, {
        tenantId,
        actor: { type: 'user', id: userId },
        aggregateId: row.id,
        documentId: row.document_id,
        payload: { reviewItemId: row.id, jobId: row.job_id, documentId: row.document_id, kind, status },
      }),
    );
  }

  private async dto(trx: Tx, id: string, userId: string): Promise<ReviewResult> {
    const r = await trx
      .selectFrom('review_item as ri')
      .innerJoin('document as d', (j) => j.onRef('d.id', '=', 'ri.document_id').onRef('d.tenant_id', '=', 'ri.tenant_id'))
      .leftJoin('document_version as dv', (j) => j.onRef('dv.id', '=', 'ri.version_id').onRef('dv.tenant_id', '=', 'ri.tenant_id'))
      .leftJoin('user as u', (j) => j.onRef('u.id', '=', 'ri.claimed_by').onRef('u.tenant_id', '=', 'ri.tenant_id'))
      .selectAll('ri')
      .select(['d.name as document_name', 'dv.page_count', 'dv.version_no', 'u.display_name as claimer_name'])
      .where('ri.id', '=', id)
      .executeTakeFirstOrThrow();
    const row = r as unknown as ReviewRow & { document_name: string; page_count: number | null; version_no: number | null; claimer_name: string | null };
    const proposed = (row.proposed ?? { templateId: null, classification: { confidence: null, candidates: [] }, values: {} }) as ProposedPayload;
    const live = row.status === 'claimed' && row.lease_until !== null && row.lease_until.getTime() > Date.now();
    const status = row.status === 'claimed' && !live ? 'open' : row.status;
    const draft = row.draft as DraftPayload | null;
    return {
      etag: row.row_version,
      item: {
        id: row.id,
        jobId: row.job_id,
        documentId: row.document_id,
        documentName: row.document_name,
        versionId: row.version_id,
        versionNo: row.version_no,
        folderId: row.folder_id,
        pageCount: row.page_count,
        status,
        reasons: (row.reasons ?? []) as ReviewReason[],
        templateId: row.template_id,
        classification: { confidence: proposed.classification?.confidence ?? null, candidates: (proposed.classification?.candidates ?? []) as ClassificationCandidate[] },
        proposed: proposed.values ?? {},
        draft: draft ? { templateId: draft.templateId ?? null, values: draft.values } : null,
        claimedBy: live && row.claimed_by ? { id: row.claimed_by, displayName: row.claimer_name } : null,
        leaseUntil: live ? row.lease_until!.toISOString() : null,
        claimedByMe: live && row.claimed_by === userId,
        createdAt: row.created_at.toISOString(),
        resolvedAt: row.resolved_at?.toISOString() ?? null,
        rowVersion: row.row_version,
      },
    };
  }
}

async function currentTenant(trx: Tx): Promise<string> {
  const { rows } = await sql<{ t: string | null }>`select app_current_tenant() as t`.execute(trx);
  const t = rows[0]?.t;
  if (!t) throw new AppError('INTERNAL', 'no tenant in the transaction');
  return t;
}
