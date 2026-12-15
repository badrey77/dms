/**
 * Metadata and link events (CORE, Phase 4; MASTER_PLAN §3.4). Thin payloads: consumers (Phase 5 search indexer,
 * records, workflow rules) re-read the document's metadata through the services. Frozen when the indexer starts.
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

/** `PUT /documents/{id}/metadata` changed at least one value. */
export const DocumentMetadataUpdated = defineEvent({
  type: 'document.metadata_updated',
  version: 1,
  aggregateType: 'document',
  payload: z.object({
    documentId: z.uuid(),
    templateId: z.uuid(),
    /** Keys of the fields whose value changed. */
    changedFields: z.array(z.string()),
    metadataVersion: z.number().int(),
  }),
});

/** `PUT /documents/{id}/template`: a template was set, changed or removed (values moved or dropped). */
export const DocumentTemplateChanged = defineEvent({
  type: 'document.template_changed',
  version: 1,
  aggregateType: 'document',
  payload: z.object({
    documentId: z.uuid(),
    fromTemplateId: z.uuid().nullable(),
    toTemplateId: z.uuid().nullable(),
    metadataVersion: z.number().int(),
  }),
});

/** `PUT /documents/{id}/tags` changed the set (tag names). */
export const DocumentTagsChanged = defineEvent({
  type: 'document.tags_changed',
  version: 1,
  aggregateType: 'document',
  payload: z.object({ documentId: z.uuid(), added: z.array(z.string()), removed: z.array(z.string()) }),
});

const LinkPayload = z.object({
  linkId: z.uuid(),
  fromDocumentId: z.uuid(),
  toDocumentId: z.uuid(),
  type: z.string(),
});

/** A link between two documents (aggregate = the `from` document). */
export const DocumentLinkAdded = defineEvent({ type: 'document.link_added', version: 1, aggregateType: 'document', payload: LinkPayload });
export const DocumentLinkRemoved = defineEvent({ type: 'document.link_removed', version: 1, aggregateType: 'document', payload: LinkPayload });

export const METADATA_EVENTS = [DocumentMetadataUpdated, DocumentTemplateChanged, DocumentTagsChanged, DocumentLinkAdded, DocumentLinkRemoved] as const;
