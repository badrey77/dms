import { DocumentMetadataUpdated, DocumentTemplateChanged } from '@dms/contracts/events';
import { normalizeFieldValue, sameValue, type MetadataValue } from '@dms/domain/metadata';
import type { Tx } from '@dms/db';
import type { AuditActor, AuditService } from '../audit/audit.service.js';
import { AppError } from '../platform/errors.js';
import type { OutboxService } from '../platform/outbox.service.js';
import { bumpMetadataVersion, setDocumentTemplate } from '../repository/document-metadata-columns.js';
import { deleteAllValues, loadFields, readValues, writeValues, type ValueProvenance, type ValueSource } from './field-values.js';
import { documentFacts } from '../repository/document-facts.js';

export interface CapturedValue extends ValueProvenance {
  fieldKey: string;
  value: MetadataValue;
}

export interface ApplyCapturedInput {
  documentId: string;
  templateId: string;
  /** The user the metadata is attributed to (reviewer, or the submitter of the ingest job). */
  userId: string;
  actor: AuditActor;
  /** `extraction` (validate stage) or `review`: shown in the audit details. */
  via: 'extraction' | 'review';
  values: readonly CapturedValue[];
}

/**
 * Writes the values the pipeline captured (T9.22) or a reviewer confirmed (T9.23): sets the template (dropping the values of
 * another one), stores each value with its source, confidence and page box, bumps the metadata version, audits the
 * change like a manual edit (the metadata history shows it) and emits the Phase 4 events. Values must already be valid for
 * their field: this re-normalizes defensively and throws METADATA_INVALID otherwise.
 */
export async function applyCapturedMetadata(
  trx: Tx,
  deps: { audit: AuditService; outbox: OutboxService },
  input: ApplyCapturedInput,
): Promise<void> {
  const doc = await documentFacts(trx, input.documentId, { forUpdate: true });
  if (!doc) throw new AppError('NOT_FOUND', 'Document not found');
  const template = await trx.selectFrom('template').select(['id', 'name', 'status']).where('id', '=', input.templateId).executeTakeFirst();
  if (!template) throw new AppError('VALIDATION_FAILED', 'Unknown template', { errors: [{ path: 'templateId', message: 'Unknown template' }] });
  const fields = await loadFields(trx, input.templateId);
  const byKey = new Map(fields.filter((f) => !f.retired).map((f) => [f.key, f]));
  const templateChanged = doc.templateId !== input.templateId;
  const before = templateChanged ? {} : await readValues(trx, input.documentId, fields);
  if (templateChanged) {
    await deleteAllValues(trx, input.documentId);
    await setDocumentTemplate(trx, input.documentId, input.templateId);
  }
  const items: { field: (typeof fields)[number]; value: MetadataValue; source: ValueSource; confidence: number | null; bbox: ValueProvenance['bbox'] }[] = [];
  const errors: { path: string; message: string }[] = [];
  for (const v of input.values) {
    const field = byKey.get(v.fieldKey);
    if (!field) {
      errors.push({ path: `values.${v.fieldKey}`, message: 'Not a field of the template' });
      continue;
    }
    const n = normalizeFieldValue(field, v.value);
    if (n.error) {
      errors.push({ path: `values.${v.fieldKey}`, message: n.error.message });
      continue;
    }
    if (n.value === null) continue;
    items.push({ field, value: n.value, source: v.source ?? input.via, confidence: v.confidence ?? null, bbox: v.bbox ?? null });
  }
  if (errors.length) throw new AppError('METADATA_INVALID', `${errors.length} values are invalid`, { errors });
  await writeValues(trx, input.documentId, items);
  const changed = items.filter((i) => !sameValue(before[i.field.key], i.value));
  if (!changed.length && !templateChanged) return;
  const version = await bumpMetadataVersion(trx, input.documentId, input.userId);
  const changes = changed.map((i) => ({ field: i.field.key, label: i.field.label, type: i.field.type, before: before[i.field.key] ?? null, after: i.value }));
  const details = { via: input.via, templateId: input.templateId, fields: changed.map((i) => i.field.label), changes };
  if (templateChanged) {
    await deps.audit.record(trx, {
      action: 'document.template_changed',
      resourceType: 'document',
      resourceId: input.documentId,
      documentId: input.documentId,
      details: { via: input.via, template: { from: null, to: template.name }, fromTemplateId: doc.templateId, toTemplateId: input.templateId, changes: [{ field: 'template', label: 'Template', type: null, before: null, after: template.name }, ...changes] },
      actor: input.actor,
    });
    await deps.outbox.emit(trx, DocumentTemplateChanged, {
      aggregateId: input.documentId,
      documentId: input.documentId,
      payload: { documentId: input.documentId, fromTemplateId: doc.templateId, toTemplateId: input.templateId, metadataVersion: version },
    });
  } else {
    await deps.audit.record(trx, { action: 'document.metadata_updated', resourceType: 'document', resourceId: input.documentId, documentId: input.documentId, details, actor: input.actor });
  }
  await deps.outbox.emit(trx, DocumentMetadataUpdated, {
    aggregateId: input.documentId,
    documentId: input.documentId,
    payload: { documentId: input.documentId, templateId: input.templateId, changedFields: changed.map((i) => i.field.key), metadataVersion: version },
  });
}
