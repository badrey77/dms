import { Injectable } from '@nestjs/common';
import {
  ANNOTATION_PAYLOAD_INPUT,
  newId,
  type Annotation,
  type AnnotationList,
  type AnnotationListQuery,
  type AnnotationType,
  type CreateAnnotation,
  type UpdateAnnotation,
} from '@dms/contracts';
import { AnnotationCreated, AnnotationDeleted, AnnotationUpdated } from '@dms/contracts/events';
import { Rights, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { DocumentAccessService, type DocumentAccess } from '../repository/document-access.service.js';
import { checkIfMatch } from '../repository/documents.service.js';
import { assertDocumentGuard } from '../repository/record-guards.js';

/** One document version never lists more than this (a viewer renders them all). */
const MAX_LIST = 2000;
/** Per document version: a guard against runaway clients. */
const MAX_PER_VERSION = 5000;

interface Row {
  id: string;
  document_id: string;
  version_id: string;
  version_no: number;
  page_no: number;
  type: string;
  status: string;
  geometry: unknown;
  payload: unknown;
  color: string | null;
  author_id: string | null;
  created_at: Date;
  updated_at: Date;
  row_version: number;
}
const COLUMNS = ['id', 'document_id', 'version_id', 'version_no', 'page_no', 'type', 'status', 'geometry', 'payload', 'color', 'author_id', 'created_at', 'updated_at', 'row_version'] as const;

export interface AnnotationResult {
  annotation: Annotation;
  etag: number;
}

/**
 * Annotations (T6.01, D-18, D-19). Rules (see docs/planning/phase6-interfaces.md §2):
 *  - read/list: READ_CONTENT (any version); create: ANNOTATE (redaction marks: REDACT instead) on the **current** version;
 *  - edit/delete: the author or a MANAGE_ACL holder, still holding ANNOTATE (REDACT for redaction marks);
 *  - redaction marks are stored `pending`; an `applied` mark is immutable (Phase 11);
 *  - every change is audited in its own transaction and emits `annotation.*` to the outbox.
 */
@Injectable()
export class AnnotationsService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: DocumentAccessService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async list(id: string, q: AnnotationListQuery): Promise<AnnotationList> {
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_CONTENT, { version: q.version ?? 'current' });
      if (!a.version) throw new AppError('NOT_FOUND', 'The document has no version yet');
      // Served by annotation_version_idx (tenant_id, version_id, page_no, created_at, id).
      let query = trx.selectFrom('annotation').select(COLUMNS).where('version_id', '=', a.version.id);
      if (q.type) query = query.where('type', 'in', q.type);
      if (q.page) query = query.where('page_no', '=', q.page);
      const rows = await query.orderBy('page_no').orderBy('created_at').orderBy('id').limit(MAX_LIST).execute();
      return {
        versionNo: a.version.versionNo,
        isCurrent: a.version.id === a.document.currentVersionId,
        items: await this.toDtos(trx, a, rows),
      };
    });
  }

  async get(id: string, aid: string): Promise<AnnotationResult> {
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_CONTENT, { version: 'none' });
      const row = await this.row(trx, id, aid, false);
      return { annotation: (await this.toDtos(trx, a, [row]))[0]!, etag: row.row_version };
    });
  }

  async create(id: string, input: CreateAnnotation, version: number | undefined): Promise<AnnotationResult> {
    const me = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const need = input.type === 'redaction' ? Rights.READ_CONTENT | Rights.REDACT : Rights.READ_CONTENT | Rights.ANNOTATE;
      const a = await this.access.loadIn(trx, id, need, { version: version ?? 'current', ...(input.type === 'redaction' ? { guard: 'content' as const } : {}) });
      const v = a.version;
      if (!v) throw new AppError('NOT_FOUND', 'The document has no version yet');
      if (v.id !== a.document.currentVersionId) throw notCurrent(v.versionNo);
      this.checkGeometry(input.type, input.geometry, v.pageCount);
      const count = await trx.selectFrom('annotation').select(sql<number>`count(*)::int`.as('n')).where('version_id', '=', v.id).executeTakeFirstOrThrow();
      if (count.n >= MAX_PER_VERSION) throw new AppError('QUOTA_EXCEEDED', `A version holds at most ${MAX_PER_VERSION} annotations`);
      const parsed = ANNOTATION_PAYLOAD_INPUT[input.type].parse(input.payload ?? {}) as Record<string, unknown>;
      const payload = input.type === 'stamp' ? await this.stampSnapshot(trx, parsed.stampId as string) : parsed;
      const aid = newId();
      const row = await trx
        .insertInto('annotation')
        .values({
          tenant_id: sql<string>`app_current_tenant()`,
          id: aid,
          document_id: id,
          version_id: v.id,
          version_no: v.versionNo,
          page_no: input.geometry.page,
          type: input.type,
          status: input.type === 'redaction' ? 'pending' : 'active',
          geometry: JSON.stringify(input.geometry),
          payload: JSON.stringify(payload),
          color: input.color ?? null,
          author_id: me,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await this.record(trx, 'annotation.created', a, row, { type: input.type, page: input.geometry.page, ...redactionDetails(input.type, payload) });
      await this.outbox.emit(trx, AnnotationCreated, { aggregateId: aid, documentId: id, payload: eventPayload(row) });
      return { annotation: (await this.toDtos(trx, a, [row]))[0]!, etag: row.row_version };
    });
  }

  async update(id: string, aid: string, ifMatch: string | undefined, input: UpdateAnnotation): Promise<AnnotationResult> {
    return this.db.tx(async (trx) => {
      const { a, row } = await this.loadForWrite(trx, id, aid);
      checkIfMatch(ifMatch, row.row_version, 'annotation');
      const type = row.type as AnnotationType;
      const set: Record<string, unknown> = {};
      if (input.geometry) {
        const pages = (await this.access.loadIn(trx, id, Rights.READ_CONTENT, { version: row.version_no })).version?.pageCount ?? null;
        this.checkGeometry(type, input.geometry, pages);
        set.geometry = JSON.stringify(input.geometry);
        set.page_no = input.geometry.page;
      }
      if (input.color !== undefined) set.color = input.color;
      if (input.payload !== undefined) set.payload = JSON.stringify(await this.payloadFor(trx, type, input.payload));
      const updated = await trx
        .updateTable('annotation')
        .set({ ...set, row_version: sql<number>`row_version + 1` })
        .where('id', '=', aid)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      await this.record(trx, 'annotation.updated', a, updated, { type, changed: Object.keys(input), page: updated.page_no });
      await this.outbox.emit(trx, AnnotationUpdated, { aggregateId: aid, documentId: id, payload: eventPayload(updated) });
      return { annotation: (await this.toDtos(trx, a, [updated]))[0]!, etag: updated.row_version };
    });
  }

  async remove(id: string, aid: string): Promise<void> {
    await this.db.tx(async (trx) => {
      const { a, row } = await this.loadForWrite(trx, id, aid);
      await trx.deleteFrom('annotation').where('id', '=', aid).execute();
      await this.record(trx, 'annotation.deleted', a, row, { type: row.type, page: row.page_no });
      await this.outbox.emit(trx, AnnotationDeleted, { aggregateId: aid, documentId: id, payload: eventPayload(row) });
    });
  }

  // ---- internals ----

  /** The annotation of this document (404 otherwise, also across tenants), the document access, and the edit rules. */
  private async loadForWrite(trx: Tx, id: string, aid: string): Promise<{ a: DocumentAccess; row: Row }> {
    const a = await this.access.loadIn(trx, id, Rights.READ_CONTENT, { version: 'none' });
    const row = await this.row(trx, id, aid, true);
    if (row.type === 'redaction') await assertDocumentGuard(trx, a.document, 'content');
    if (row.version_id !== a.document.currentVersionId) throw notCurrent(row.version_no);
    if (row.status === 'applied') throw new AppError('INVALID_TRANSITION', 'An applied redaction cannot be changed');
    // A pending mark that belongs to a redaction run still in progress is frozen: the burn-in uses the geometry the request saw.
    if (row.type === 'redaction' && row.status === 'pending') {
      const open = await sql<{ n: number }>`select 1 as n from redaction_run where version_id = ${row.version_id} and status in ('requested', 'running') and ${row.id}::uuid = any(mark_ids) limit 1`.execute(trx);
      if (open.rows.length > 0) throw new AppError('INVALID_TRANSITION', 'This redaction mark is part of a redaction that is being applied');
    }
    if (!this.canEdit(a.mask, row)) {
      await this.audit.recordDenied({
        action: 'annotation.access_denied',
        resourceType: 'annotation',
        resourceId: aid,
        documentId: id,
        details: { required: toWireNames(row.type === 'redaction' ? Rights.REDACT : Rights.ANNOTATE), held: a.rights },
      });
      throw new AppError('ACL_DENIED', 'You can only change your own annotations, unless you manage the document permissions');
    }
    return { a, row };
  }

  /** Author or MANAGE_ACL holder, who still holds ANNOTATE (REDACT for redaction marks) on the document. */
  private canEdit(mask: number, row: Pick<Row, 'type' | 'author_id' | 'status'>): boolean {
    if (row.status === 'applied') return false;
    const right = row.type === 'redaction' ? Rights.REDACT : Rights.ANNOTATE;
    if ((mask & right) === 0) return false;
    return row.author_id === this.ctx.requirePrincipal().userId || (mask & Rights.MANAGE_ACL) !== 0;
  }

  private async row(trx: Tx, id: string, aid: string, forUpdate: boolean): Promise<Row> {
    let q = trx.selectFrom('annotation').select(COLUMNS).where('id', '=', aid).where('document_id', '=', id);
    if (forUpdate) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw new AppError('NOT_FOUND', 'Annotation not found');
    return row;
  }

  private checkGeometry(type: AnnotationType, g: { page: number; rects?: unknown }, pages: number | null): void {
    const errors: { path: string; message: string }[] = [];
    if (pages !== null && g.page > pages) errors.push({ path: 'geometry.page', message: `The version has ${pages} page(s)` });
    if (g.rects && type !== 'highlight') errors.push({ path: 'geometry.rects', message: 'Only highlights carry several rectangles' });
    if (errors.length) throw new AppError('VALIDATION_FAILED', 'Invalid geometry', { errors });
  }

  /** The payload of an update, checked against the stored type (a type never changes). */
  private async payloadFor(trx: Tx, type: AnnotationType, raw: unknown): Promise<Record<string, unknown>> {
    const schema = ANNOTATION_PAYLOAD_INPUT[type];
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', `The payload does not fit a ${type} annotation`, {
        errors: parsed.error.issues.map((i) => ({ path: ['payload', ...i.path].join('.'), message: i.message })),
      });
    }
    if (type === 'stamp') return this.stampSnapshot(trx, (parsed.data as { stampId: string }).stampId);
    return parsed.data as Record<string, unknown>;
  }

  private async stampSnapshot(trx: Tx, stampId: string): Promise<Record<string, unknown>> {
    const s = await trx.selectFrom('stamp').select(['id', 'label', 'color']).where('id', '=', stampId).executeTakeFirst();
    if (!s) throw new AppError('VALIDATION_FAILED', 'Unknown stamp', { errors: [{ path: 'payload.stampId', message: 'Unknown stamp' }] });
    return { stampId: s.id, label: s.label, color: s.color };
  }

  private record(trx: Tx, action: string, a: DocumentAccess, row: Row, details: Record<string, unknown>): Promise<void> {
    return this.audit.record(trx, { action, resourceType: 'annotation', resourceId: row.id, documentId: a.document.id, versionNo: row.version_no, details: { name: a.document.name, ...details } });
  }

  private async toDtos(trx: Tx, a: DocumentAccess, rows: Row[]): Promise<Annotation[]> {
    const users = await this.users.summaries(trx, rows.map((r) => r.author_id));
    return rows.map(
      (r) =>
        ({
          id: r.id,
          documentId: r.document_id,
          versionNo: r.version_no,
          page: r.page_no,
          type: r.type,
          status: r.status,
          geometry: r.geometry,
          payload: r.payload,
          color: r.color,
          author: r.author_id ? (users.get(r.author_id) ?? null) : null,
          canEdit: this.canEdit(a.mask, r) && r.version_id === a.document.currentVersionId,
          createdAt: r.created_at.toISOString(),
          updatedAt: r.updated_at.toISOString(),
          rowVersion: r.row_version,
        }) as Annotation,
    );
  }
}

function notCurrent(no: number): AppError {
  return new AppError('VERSION_NOT_CURRENT', `Version ${no} is not the current version: its annotations are read-only`);
}

function eventPayload(row: Row) {
  return { annotationId: row.id, documentId: row.document_id, versionId: row.version_id, versionNo: row.version_no, type: row.type as AnnotationType, page: row.page_no };
}

function redactionDetails(type: AnnotationType, payload: unknown): Record<string, unknown> {
  return type === 'redaction' ? { reasonCode: (payload as { reasonCode: string }).reasonCode } : {};
}
