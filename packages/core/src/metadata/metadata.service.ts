import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  METADATA_HISTORY_ACTIONS,
  decodeCursor,
  encodeCursor,
  type ChangeTemplate,
  type DocumentMetadata,
  type FieldValue,
  type MetadataChange,
  type MetadataHistoryEntry,
  type MetadataHistoryPage,
  type PageQuery,
  type TemplateFieldType,
  type VersionMetadata,
} from '@dms/contracts';
import { DocumentMetadataUpdated, DocumentTemplateChanged } from '@dms/contracts/events';
import { canEditMetadata } from '@dms/domain/lifecycle';
import { normalizeFieldValue, sameValue, validateMetadata, type FieldError, type MetadataValue } from '@dms/domain/metadata';
import { Rights } from '@dms/domain/rights';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { UsersService } from '../iam/users.service.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { DocumentAccessService, type DocumentRecord } from '../repository/document-access.service.js';
import { DocumentLinksService } from '../repository/links.service.js';
import { checkIfMatch, templateRef } from '../repository/documents.service.js';
import { bumpMetadataVersion, metadataStamp, setDocumentTemplate } from '../repository/document-metadata-columns.js';
import { deleteAllValues, loadFields, readProvenance, readValues, writeValues, type FieldRow, type ValueSource } from './field-values.js';
import { documentTags } from './tags.service.js';

export interface MetadataResult {
  metadata: DocumentMetadata;
  etag: number;
}

const HistoryCursor = z.object({ t: z.string(), id: z.uuid() });

interface StoredChange extends MetadataChange {
  type: TemplateFieldType | null;
}

/**
 * Document metadata (T4.02) and its history (T4.05). Values are typed EAV rows (`field-values.ts`), validated with
 * `@dms/domain/metadata`. The metadata ETag is `document.metadata_version`. Every change is audited with a
 * before/after diff (the history is read back from those rows) and emits an event for the Phase 5 indexer.
 */
@Injectable()
export class MetadataService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly access: DocumentAccessService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly links: DocumentLinksService,
  ) {}

  async get(id: string): Promise<MetadataResult> {
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      return this.toResult(trx, a.document);
    });
  }

  /** `PUT /documents/{id}/metadata`: the whole set of values of the document's template. */
  async update(id: string, ifMatch: string | undefined, input: { values: Record<string, unknown> }): Promise<MetadataResult> {
    return this.db.tx(async (trx) => {
      const doc = await this.loadForEdit(trx, id, ifMatch);
      if (!doc.templateId) {
        const keys = Object.keys(input.values);
        if (keys.length) throw invalid(keys.map((k) => ({ field: k, code: 'unknown_field', message: `"${k}" is not a field: the document has no template` })));
        return this.toResult(trx, doc);
      }
      const fields = await loadFields(trx, doc.templateId);
      const result = validateMetadata(fields, input.values);
      const errors = [...result.errors, ...(await this.unknownUsers(trx, fields, result.values))];
      if (errors.length) throw invalid(errors);
      const before = await readValues(trx, id, fields);
      const active = fields.filter((f) => !f.retired);
      const changed = active.filter((f) => !sameValue(before[f.key], result.values[f.key]));
      if (!changed.length) return this.toResult(trx, doc);
      await writeValues(trx, id, changed.map((f) => ({ field: f, value: result.values[f.key] ?? null })));
      const version = await this.bump(trx, id);
      const changes = changed.map((f) => change(f, before[f.key] ?? null, result.values[f.key] ?? null));
      await this.audit.record(trx, {
        action: 'document.metadata_updated',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: { templateId: doc.templateId, fields: changed.map((f) => f.label), changes },
      });
      await this.outbox.emit(trx, DocumentMetadataUpdated, {
        aggregateId: id,
        documentId: id,
        payload: { documentId: id, templateId: doc.templateId, changedFields: changed.map((f) => f.key), metadataVersion: version },
      });
      return this.toResult(trx, { ...doc, metadataVersion: version });
    });
  }

  /**
   * `PUT /documents/{id}/template`: move values to the new template (by `mapping`, else same key and type), apply
   * `values`, fill defaults; required fields may stay empty. Values that do not move are deleted (kept in history).
   */
  async changeTemplate(id: string, ifMatch: string | undefined, input: ChangeTemplate): Promise<MetadataResult> {
    return this.db.tx(async (trx) => {
      const doc = await this.loadForEdit(trx, id, ifMatch);
      if (input.templateId !== null && input.templateId === doc.templateId) {
        if (!input.values || !Object.keys(input.values).length) return this.toResult(trx, doc);
        const fields = await loadFields(trx, input.templateId);
        const current = await readValues(trx, id, fields);
        const merged = { ...withoutRetired(fields, current), ...input.values };
        return this.updateInTx(trx, doc, fields, merged);
      }
      let target: { id: string; name: string } | null = null;
      if (input.templateId) {
        const t = await trx.selectFrom('template').select(['id', 'name', 'status']).where('id', '=', input.templateId).executeTakeFirst();
        if (!t || t.status !== 'active') {
          throw new AppError('VALIDATION_FAILED', 'Choose an active template', { errors: [{ path: 'templateId', message: 'Not an active template' }] });
        }
        target = { id: t.id, name: t.name };
      }
      const oldFields = doc.templateId ? await loadFields(trx, doc.templateId) : [];
      const oldValues = await readValues(trx, id, oldFields);
      const newFields = target ? await loadFields(trx, target.id) : [];
      const activeNew = newFields.filter((f) => !f.retired);
      const mapping = input.mapping ?? {};
      const carried: Record<string, unknown> = {};
      const source = new Map<string, FieldRow>();
      const errors: FieldError[] = [];
      for (const f of oldFields) {
        const v = oldValues[f.key];
        if (v === undefined || v === null) continue;
        let to: string | null;
        if (Object.prototype.hasOwnProperty.call(mapping, f.key)) to = mapping[f.key] ?? null;
        else to = activeNew.some((n) => n.key === f.key && n.type === f.type && n.multi === f.multi) ? f.key : null;
        if (to === null) continue;
        const n = activeNew.find((x) => x.key === to);
        if (!n) {
          errors.push({ field: to, code: 'unknown_field', message: `"${to}" is not a field of the new template` });
          continue;
        }
        carried[to] = n.multi && !Array.isArray(v) ? [v] : !n.multi && Array.isArray(v) ? v[0] : v;
        source.set(to, f);
      }
      if (!target && input.values && Object.keys(input.values).length) {
        for (const k of Object.keys(input.values)) errors.push({ field: k, code: 'unknown_field', message: `"${k}" is not a field: no template` });
      }
      const merged = { ...carried, ...(input.values ?? {}) };
      const result = validateMetadata(newFields, merged, { skipRequired: true });
      errors.push(...result.errors, ...(await this.unknownUsers(trx, newFields, result.values)));
      if (errors.length) throw invalid(errors);
      const values: Record<string, MetadataValue> = { ...result.values };
      for (const f of activeNew) {
        if (values[f.key] === null && f.defaultValue !== null) values[f.key] = normalizeFieldValue(f, f.defaultValue).value;
      }
      await deleteAllValues(trx, id);
      await writeValues(trx, id, activeNew.filter((f) => values[f.key] !== null && values[f.key] !== undefined).map((f) => ({ field: f, value: values[f.key]! })));
      await setDocumentTemplate(trx, id, target?.id ?? null);
      const version = await this.bump(trx, id);
      const fromName = doc.templateId ? ((await templateRef(trx, doc.templateId))?.name ?? null) : null;
      const changes: StoredChange[] = [{ field: 'template', label: 'Template', type: null, before: fromName, after: target?.name ?? null }];
      const moved = new Set([...source.values()].map((f) => f.key));
      for (const f of oldFields) {
        const v = oldValues[f.key];
        if (v !== undefined && v !== null && !moved.has(f.key)) changes.push(change(f, v, null));
      }
      for (const f of activeNew) {
        const v = values[f.key] ?? null;
        if (v === null) continue;
        const from = source.get(f.key);
        changes.push(change(f, from ? (oldValues[from.key] ?? null) : null, v));
      }
      await this.audit.record(trx, {
        action: 'document.template_changed',
        resourceType: 'document',
        resourceId: id,
        documentId: id,
        details: { template: { from: fromName, to: target?.name ?? null }, fromTemplateId: doc.templateId, toTemplateId: target?.id ?? null, changes },
      });
      await this.outbox.emit(trx, DocumentTemplateChanged, {
        aggregateId: id,
        documentId: id,
        payload: { documentId: id, fromTemplateId: doc.templateId, toTemplateId: target?.id ?? null, metadataVersion: version },
      });
      return this.toResult(trx, { ...doc, templateId: target?.id ?? null, metadataVersion: version });
    });
  }

  /** `GET /documents/{id}/metadata/history`: metadata, template and tag changes from the audit log, newest first. */
  async history(id: string, page: PageQuery): Promise<MetadataHistoryPage> {
    return this.db.read(async (trx) => {
      await this.access.loadIn(trx, id, Rights.READ_META, { version: 'none' });
      let q = trx
        .selectFrom('audit_event')
        .select(['id', 'occurred_at', 'action', 'actor_type', 'actor_id', 'details'])
        .where('document_id', '=', id)
        .where('outcome', '=', 'success')
        .where('action', 'in', [...METADATA_HISTORY_ACTIONS])
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .limit(page.limit + 1);
      if (page.cursor) {
        const c = decodeCursor(page.cursor, HistoryCursor);
        if (!c) throw new AppError('VALIDATION_FAILED', 'Invalid cursor');
        q = q.where((eb) => eb(eb.tuple(eb.ref('occurred_at'), eb.ref('id')), '<', eb.tuple(eb.val(new Date(c.t)), eb.val(c.id))));
      }
      const rows = await q.execute();
      const raw = rows.slice(0, page.limit);
      // Link entries show the other document's current name, and only when the caller can read it (like the links list).
      const otherEnd = (r: (typeof raw)[number]) => {
        const d = (r.details ?? {}) as { from?: string; to?: string };
        return d.from === id ? d.to : d.from;
      };
      const linkRows = raw.filter((r) => LINK_ACTIONS.has(r.action));
      const readable = linkRows.length ? await this.links.readableEnds(trx, linkRows.map(otherEnd).filter((x): x is string => !!x)) : new Map<string, { name: string }>();
      const pageRows = raw.filter((r) => !LINK_ACTIONS.has(r.action) || readable.has(otherEnd(r) ?? ''));
      const items: MetadataHistoryEntry[] = pageRows.map((r) => ({
        id: r.id,
        occurredAt: r.occurred_at.toISOString(),
        action: r.action as MetadataHistoryEntry['action'],
        actor: null,
        changes: LINK_ACTIONS.has(r.action) ? linkChange(r.action, r.details, readable.get(otherEnd(r)!)!.name) : readChanges(r.details),
      }));
      const userValueIds = items.flatMap((e) =>
        e.changes.filter((c) => c.type === 'user').flatMap((c) => [c.before, c.after].flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === 'string')),
      );
      const users = await this.users.summaries(trx, [...pageRows.filter((r) => r.actor_type === 'user').map((r) => r.actor_id), ...userValueIds]);
      pageRows.forEach((r, i) => {
        items[i]!.actor = r.actor_type === 'user' && r.actor_id ? (users.get(r.actor_id) ?? null) : null;
      });
      const last = raw.at(-1);
      return {
        items,
        nextCursor: rows.length > page.limit && last ? encodeCursor({ t: last.occurred_at.toISOString(), id: last.id }) : null,
        users: [...new Set(userValueIds)].map((u) => users.get(u)).filter((u) => !!u),
      };
    });
  }

  /**
   * `GET /documents/{id}/versions/{v}/metadata` (READ_META): the metadata as it was when version `v` was created,
   * rebuilt by undoing, newest first, every metadata, template and tag change audited after that instant.
   */
  async atVersion(id: string, versionNo: number): Promise<VersionMetadata> {
    return this.db.read(async (trx) => {
      const a = await this.access.loadIn(trx, id, Rights.READ_META, { version: versionNo });
      const asOf = a.version!.createdAt;
      const current = (await this.toResult(trx, a.document)).metadata;
      const events = await trx
        .selectFrom('audit_event')
        .select(['action', 'details'])
        .where('document_id', '=', id)
        .where('outcome', '=', 'success')
        .where('action', 'in', ['document.metadata_updated', 'document.template_changed', 'document.tags_changed'])
        .where('occurred_at', '>', asOf)
        .orderBy('occurred_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      const values: Record<string, FieldValue> = { ...current.values };
      let templateId = current.template?.id ?? null;
      let tagNames: string[] | null = null;
      for (const e of events) {
        const d = (e.details ?? {}) as { fromTemplateId?: string | null };
        if (e.action === 'document.template_changed') templateId = d.fromTemplateId ?? null;
        for (const c of readChanges(e.details)) {
          if (c.field === 'template') continue;
          if (c.field === 'tags') tagNames = Array.isArray(c.before) ? (c.before as string[]) : [];
          else values[c.field] = (c.before ?? null) as FieldValue;
        }
      }
      const fields = templateId ? await loadFields(trx, templateId) : [];
      const keys = new Set(fields.map((f) => f.key));
      const kept: Record<string, FieldValue> = {};
      for (const f of fields) {
        const v = values[f.key] ?? null;
        if (!f.retired || v !== null) kept[f.key] = v;
      }
      for (const [k, v] of Object.entries(values)) if (!keys.has(k) && v !== null && templateId === (current.template?.id ?? null)) kept[k] = v;
      const tags = tagNames === null ? current.tags : await this.tagsByName(trx, tagNames);
      const userIds = fields.filter((f) => f.type === 'user').flatMap((f) => (Array.isArray(kept[f.key]) ? (kept[f.key] as string[]) : kept[f.key] ? [kept[f.key] as string] : []));
      const users = await this.users.summaries(trx, userIds);
      return {
        ...current,
        template: templateId === (current.template?.id ?? null) ? current.template : await templateRef(trx, templateId),
        values: kept,
        tags,
        users: [...new Set(userIds)].map((u) => users.get(u)).filter((u) => !!u),
        versionNo,
        asOf: asOf.toISOString(),
        reconstructed: true,
        fieldLabels: Object.fromEntries(Object.keys(kept).map((k) => [k, fields.find((f) => f.key === k)?.label ?? k])),
      };
    });
  }

  private async tagsByName(trx: Tx, names: readonly string[]) {
    if (!names.length) return [];
    const rows = await trx.selectFrom('tag').select(['id', 'name', 'color']).where(sql<SqlBool>`lower(name) = any(${sql.val(names.map((n) => n.toLowerCase()))}::text[])`).execute();
    return rows.sort((x, y) => x.name.toLowerCase().localeCompare(y.name.toLowerCase()));
  }

  // ---- helpers ----

  private async updateInTx(trx: Tx, doc: DocumentRecord, fields: FieldRow[], input: Record<string, unknown>): Promise<MetadataResult> {
    const result = validateMetadata(fields, input, { skipRequired: true });
    const errors = [...result.errors, ...(await this.unknownUsers(trx, fields, result.values))];
    if (errors.length) throw invalid(errors);
    const before = await readValues(trx, doc.id, fields);
    const changed = fields.filter((f) => !f.retired && !sameValue(before[f.key], result.values[f.key]));
    if (!changed.length) return this.toResult(trx, doc);
    await writeValues(trx, doc.id, changed.map((f) => ({ field: f, value: result.values[f.key] ?? null })));
    const version = await this.bump(trx, doc.id);
    await this.audit.record(trx, {
      action: 'document.metadata_updated',
      resourceType: 'document',
      resourceId: doc.id,
      documentId: doc.id,
      details: { templateId: doc.templateId, fields: changed.map((f) => f.label), changes: changed.map((f) => change(f, before[f.key] ?? null, result.values[f.key] ?? null)) },
    });
    await this.outbox.emit(trx, DocumentMetadataUpdated, {
      aggregateId: doc.id,
      documentId: doc.id,
      payload: { documentId: doc.id, templateId: doc.templateId!, changedFields: changed.map((f) => f.key), metadataVersion: version },
    });
    return this.toResult(trx, { ...doc, metadataVersion: version });
  }

  private async loadForEdit(trx: Tx, id: string, ifMatch: string | undefined): Promise<DocumentRecord> {
    const a = await this.access.loadIn(trx, id, Rights.EDIT_META, { forUpdate: true, version: 'none', guard: 'metadata' });
    checkIfMatch(ifMatch, a.document.metadataVersion, 'metadata');
    if (!canEditMetadata(a.document.status)) throw new AppError('INVALID_TRANSITION', `The metadata of a document in status ${a.document.status} cannot change`);
    return a.document;
  }

  private bump(trx: Tx, id: string): Promise<number> {
    return bumpMetadataVersion(trx, id, this.ctx.requirePrincipal().userId);
  }

  /** `user` field values that are not users of the tenant. */
  private async unknownUsers(trx: Tx, fields: readonly FieldRow[], values: Record<string, MetadataValue>): Promise<FieldError[]> {
    const userFields = fields.filter((f) => f.type === 'user' && values[f.key] !== null && values[f.key] !== undefined);
    if (!userFields.length) return [];
    const ids = [...new Set(userFields.flatMap((f) => (Array.isArray(values[f.key]) ? (values[f.key] as string[]) : [values[f.key] as string])))];
    const found = new Set((await trx.selectFrom('user').select('id').where(sql<SqlBool>`id = any(${sql.val(ids)}::uuid[])`).execute()).map((u) => u.id));
    return userFields
      .filter((f) => (Array.isArray(values[f.key]) ? (values[f.key] as string[]) : [values[f.key] as string]).some((u) => !found.has(u)))
      .map((f) => ({ field: f.key, code: 'unknown_user' as const, message: `${f.label}: unknown user` }));
  }

  private async toResult(trx: Tx, doc: DocumentRecord): Promise<MetadataResult> {
    const fields = doc.templateId ? await loadFields(trx, doc.templateId) : [];
    const stored = await readValues(trx, doc.id, fields);
    const values: Record<string, FieldValue> = {};
    for (const f of fields) {
      const v = stored[f.key];
      if (!f.retired) values[f.key] = (v ?? null) as FieldValue;
      else if (v !== undefined && v !== null) values[f.key] = v as FieldValue;
    }
    const storedProvenance = await readProvenance(trx, doc.id, fields);
    const provenance: Record<string, { source: ValueSource; confidence: number | null }> = {};
    for (const k of Object.keys(values)) if (values[k] !== null && storedProvenance[k]) provenance[k] = storedProvenance[k];
    const meta = await metadataStamp(trx, doc.id);
    const userIds = fields.filter((f) => f.type === 'user').flatMap((f) => (Array.isArray(stored[f.key]) ? (stored[f.key] as string[]) : stored[f.key] ? [stored[f.key] as string] : []));
    const users = await this.users.summaries(trx, [...userIds, meta.updatedBy]);
    return {
      etag: doc.metadataVersion,
      metadata: {
        documentId: doc.id,
        template: await templateRef(trx, doc.templateId),
        values,
        provenance,
        tags: await documentTags(trx, doc.id),
        users: [...new Set(userIds)].map((u) => users.get(u)).filter((u) => !!u),
        updatedAt: meta.updatedAt?.toISOString() ?? null,
        updatedBy: meta.updatedBy ? (users.get(meta.updatedBy) ?? null) : null,
        metadataVersion: doc.metadataVersion,
      },
    };
  }
}

function change(f: FieldRow, before: MetadataValue, after: MetadataValue): StoredChange {
  return { field: f.key, label: f.label, type: f.type, before, after };
}

function withoutRetired(fields: readonly FieldRow[], values: Record<string, MetadataValue>): Record<string, MetadataValue> {
  const out: Record<string, MetadataValue> = {};
  for (const f of fields) if (!f.retired && values[f.key] !== undefined) out[f.key] = values[f.key]!;
  return out;
}

function invalid(errors: readonly FieldError[]): AppError {
  return new AppError('METADATA_INVALID', errors.length === 1 ? errors[0]!.message : `${errors.length} values are invalid`, {
    errors: errors.map((e) => ({ path: `values.${e.field}`, field: e.field, code: e.code, message: e.message })),
  });
}

const LINK_ACTIONS = new Set(['document.link_added', 'document.link_removed']);

/** A link added or removed as one `links` change: `"<type>: <document name>"` after (added) or before (removed). */
function linkChange(action: string, details: unknown, name: string): MetadataChange[] {
  const type = String((details as { type?: unknown } | null)?.type ?? 'related');
  const text = `${type}: ${name}`;
  const added = action === 'document.link_added';
  return [{ field: 'links', label: 'Links', type: null, before: added ? null : text, after: added ? text : null }];
}

function readChanges(details: unknown): MetadataChange[] {
  const raw = (details as { changes?: unknown } | null)?.changes;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
    .map((c) => ({
      field: String(c.field ?? ''),
      label: String(c.label ?? c.field ?? ''),
      type: (typeof c.type === 'string' ? c.type : null) as MetadataChange['type'],
      before: c.before ?? null,
      after: c.after ?? null,
    }));
}
