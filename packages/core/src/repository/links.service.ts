import { Injectable } from '@nestjs/common';
import { newId, type DocumentLink, type DocumentLinks, type LinkType } from '@dms/contracts';
import { DocumentLinkAdded, DocumentLinkRemoved } from '@dms/contracts/events';
import { applyDocumentOverlays } from '@dms/domain/acl';
import { IN_CAPTURE, canEditMetadata, type DocumentStatus } from '@dms/domain/lifecycle';
import { Rights, toWireNames } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService, aclFilter } from '../iam/authorization.service.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { DocumentAccessService } from './document-access.service.js';

const MAX_LINKS = 500;

type LinkRow = { id: string; from_document_id: string; to_document_id: string; link_type: string; created_by: string | null; created_at: Date };

/**
 * Document links (T4.04, D-21 link types). A link is visible only when the caller can read both ends (READ_META
 * after overlays); hidden ends are left out of lists and are 404 on create/delete, never 403.
 */
@Injectable()
export class DocumentLinksService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: DocumentAccessService,
    private readonly authz: AuthorizationService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async list(id: string): Promise<DocumentLinks> {
    return this.db.read(async (trx) => {
      await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      // Two indexed lookups (from: unique index prefix; to: document_link_to_idx), then the other ends by primary key.
      const out = await linkQuery(trx).where('from_document_id', '=', id).limit(MAX_LINKS).execute();
      const inc = await linkQuery(trx).where('to_document_id', '=', id).limit(MAX_LINKS).execute();
      const rows = [...out, ...inc].sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || (a.id < b.id ? 1 : -1)).slice(0, MAX_LINKS);
      const ends = await this.readableEnds(trx, rows.map((r) => (r.from_document_id === id ? r.to_document_id : r.from_document_id)));
      const visible = rows.filter((r) => ends.has(r.from_document_id === id ? r.to_document_id : r.from_document_id));
      const users = await this.users.summaries(trx, visible.map((r) => r.created_by));
      return { items: visible.map((r) => toDto(r, id, ends, users)) };
    });
  }

  async create(id: string, input: { targetId: string; type: LinkType }): Promise<DocumentLink> {
    if (input.targetId === id) throw new AppError('VALIDATION_FAILED', 'A document cannot be linked to itself', { errors: [{ path: 'targetId', message: 'Same document' }] });
    return this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true, version: 'none', guard: 'metadata' });
      if (!canEditMetadata(a.document.status)) throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot get links`);
      const ends = await this.readableEnds(trx, [input.targetId]);
      if (!ends.has(input.targetId)) throw new AppError('NOT_FOUND', 'Target document not found');
      let dup = linkQuery(trx).where((eb) =>
        eb.or([
          eb.and([eb('from_document_id', '=', id), eb('to_document_id', '=', input.targetId)]),
          ...(input.type === 'related' ? [eb.and([eb('from_document_id', '=', input.targetId), eb('to_document_id', '=', id)])] : []),
        ]),
      );
      dup = dup.where('link_type', '=', input.type);
      if (await dup.executeTakeFirst()) throw new AppError('CONFLICT', 'These documents are already linked this way');
      const me = this.ctx.requirePrincipal().userId;
      const linkId = newId();
      const row = await trx
        .insertInto('document_link')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id: linkId, from_document_id: id, to_document_id: input.targetId, link_type: input.type, created_by: me })
        .returning(['id', 'from_document_id', 'to_document_id', 'link_type', 'created_by', 'created_at'])
        .executeTakeFirstOrThrow();
      const target = ends.get(input.targetId)!;
      await this.audit.record(trx, {
        action: 'document.link_added',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: { linkId, type: input.type, from: id, to: input.targetId, name: target.name },
      });
      await this.outbox.emit(trx, DocumentLinkAdded, { aggregateId: id, documentId: id, payload: { linkId, fromDocumentId: id, toDocumentId: input.targetId, type: input.type } });
      return toDto(row, id, ends, await this.users.summaries(trx, [me]));
    });
  }

  async remove(id: string, linkId: string): Promise<void> {
    await this.db.tx(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true, version: 'none', guard: 'metadata' });
      const link = await linkQuery(trx)
        .where('id', '=', linkId)
        .where((eb) => eb.or([eb('from_document_id', '=', id), eb('to_document_id', '=', id)]))
        .executeTakeFirst();
      if (!link) throw new AppError('NOT_FOUND', 'Link not found');
      const other = link.from_document_id === id ? link.to_document_id : link.from_document_id;
      const ends = await this.readableEnds(trx, [other]);
      if (!ends.has(other)) throw new AppError('NOT_FOUND', 'Link not found');
      if (!canEditMetadata(a.document.status)) throw new AppError('INVALID_TRANSITION', `A document in status ${a.document.status} cannot change its links`);
      await trx.deleteFrom('document_link').where('id', '=', linkId).execute();
      await this.audit.record(trx, {
        action: 'document.link_removed',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: { linkId, type: link.link_type, from: link.from_document_id, to: link.to_document_id, name: ends.get(other)!.name },
      });
      await this.outbox.emit(trx, DocumentLinkRemoved, {
        aggregateId: link.from_document_id,
        documentId: link.from_document_id,
        payload: { linkId, fromDocumentId: link.from_document_id, toDocumentId: link.to_document_id, type: link.link_type },
      });
    });
  }

  /**
   * The documents among `ids` the caller may see (READ_META after overlays; not trashed, not deleted, in-capture
   * documents only for their uploader and reviewers), by primary key with the D-16 rights.
   */
  /** The documents among `ids` the caller can read (READ_META after overlays; not trashed, not hidden in capture). */
  async readableEnds(trx: Tx, ids: readonly string[]): Promise<Map<string, EndRow & { rights: ReturnType<typeof toWireNames> }>> {
    const out = new Map<string, EndRow & { rights: ReturnType<typeof toWireNames> }>();
    const unique = [...new Set(ids)];
    if (!unique.length) return out;
    const principal = this.ctx.requirePrincipal();
    const ps = this.authz.principalSetOf(principal);
    const readable = await this.authz.readableAclIds(trx, ps);
    const seesCapture = this.authz.hasPermission(principal, 'capture.review');
    const rows = await trx
      .selectFrom('document as d')
      .leftJoin('document_version as v', (j) => j.onRef('v.id', '=', 'd.current_version_id'))
      .leftJoin('document_lock as l', (j) => j.onRef('l.document_id', '=', 'd.id').on('l.expires_at', '>', sql<Date>`now()`))
      .select(['d.id', 'd.name', 'd.status', 'd.folder_id', 'd.acl_id', 'd.created_by', 'd.legal_hold', 'v.mime', 'l.locked_by'])
      .where(sql<SqlBool>`d.id = any(${sql.val(unique)}::uuid[])`)
      .where('d.deleted_at', 'is', null)
      .where('d.status', '<>', 'trashed')
      .where(aclFilter('d.acl_id', readable))
      .where(sql<SqlBool>`(${seesCapture} or d.status <> all(${sql.val([...IN_CAPTURE])}::doc_status[]) or d.created_by = ${principal.userId}::uuid)`)
      .execute();
    const masks = await this.authz.masksForAcls(trx, rows.map((r) => r.acl_id), ps);
    for (const r of rows) {
      const mask = applyDocumentOverlays(masks.get(r.acl_id) ?? 0, {
        status: r.status as DocumentStatus,
        createdBy: r.created_by,
        legalHold: r.legal_hold,
        lockedBy: r.locked_by ?? null,
        userId: principal.userId,
        seesCapture,
      });
      if ((mask & Rights.READ_META) === 0) continue;
      out.set(r.id, { id: r.id, name: r.name, status: r.status as DocumentStatus, folderId: r.folder_id, mime: r.mime ?? null, rights: toWireNames(mask) });
    }
    return out;
  }
}

interface EndRow {
  id: string;
  name: string;
  status: DocumentStatus;
  folderId: string;
  mime: string | null;
}

function linkQuery(trx: Tx) {
  return trx.selectFrom('document_link').select(['id', 'from_document_id', 'to_document_id', 'link_type', 'created_by', 'created_at']);
}

function toDto(r: LinkRow, self: string, ends: Map<string, EndRow & { rights: ReturnType<typeof toWireNames> }>, users: Map<string, { id: string; displayName: string; email: string | null }>): DocumentLink {
  const outgoing = r.from_document_id === self;
  const other = ends.get(outgoing ? r.to_document_id : r.from_document_id)!;
  return {
    id: r.id,
    type: r.link_type as LinkType,
    direction: outgoing ? 'outgoing' : 'incoming',
    document: { id: other.id, name: other.name, status: other.status, mime: other.mime, folderId: other.folderId, rights: other.rights },
    createdBy: (r.created_by && users.get(r.created_by)) || { id: '00000000-0000-0000-0000-000000000000', displayName: 'System', email: null },
    createdAt: r.created_at.toISOString(),
  };
}
