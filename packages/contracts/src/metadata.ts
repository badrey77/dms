/**
 * Phase 4 "Metadata" (CORE): templates and fields (T4.01), document metadata (T4.02), tags (T4.03), links (T4.04)
 * and metadata history (T4.05). See docs/planning/phase4-interfaces.md. The validation rules live in
 * `@dms/domain/metadata` (the same code can run in the browser).
 */
import { z } from 'zod';
import { UserSummarySchema } from './iam.js';
import { DocumentStatusSchema } from './phase1/index.js';
import { PageQuerySchema, cursorPage } from './pagination.js';
import { RightsSchema } from './rights.js';
import { TemplateRefSchema, TemplateStatusSchema } from './template-ref.js';

const dateTime = () => z.iso.datetime({ offset: true });

/** Same list as `FIELD_TYPES` in @dms/domain/metadata (a unit test keeps them equal). */
export const TEMPLATE_FIELD_TYPES = ['text', 'longtext', 'number', 'money', 'date', 'datetime', 'boolean', 'enum', 'user', 'lookup'] as const;
export const TemplateFieldTypeSchema = z.enum(TEMPLATE_FIELD_TYPES).meta({ id: 'TemplateFieldType' });
export type TemplateFieldType = z.infer<typeof TemplateFieldTypeSchema>;

/** Template and field keys: `invoice_no` (Phase 5 search uses `invoice_no:value`). */
export const MetadataKeySchema = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'lowercase letters, digits and _, starting with a letter');

// ---- values ----

export const MoneyValueSchema = z
  .object({ amount: z.number(), currency: z.string().regex(/^[A-Z]{3}$/) })
  .meta({ id: 'MoneyValue', description: 'An amount and its ISO 4217 currency' });
export type MoneyValue = z.infer<typeof MoneyValueSchema>;

/** One value: text/enum/user id/lookup/date (`YYYY-MM-DD`)/datetime (ISO) as a string, a number, a boolean, or money. */
export const FieldScalarSchema = z.union([z.string(), z.number(), z.boolean(), MoneyValueSchema]).meta({ id: 'FieldScalar' });
/** A field's value: a scalar, an array of scalars (`multi` fields), or null (no value). */
export const FieldValueSchema = z.union([FieldScalarSchema, z.array(FieldScalarSchema), z.null()]).meta({ id: 'FieldValue' });
export type FieldValue = z.infer<typeof FieldValueSchema>;

/**
 * Input values. Money may also be sent as a bare number (the field's currency) or `{amount: "12.50"}`; numbers as
 * numeric strings. The server normalizes; GET returns the normalized form.
 */
export const MetadataValuesSchema = z.record(MetadataKeySchema, z.unknown()).meta({ id: 'MetadataValues' });

// ---- templates (T4.01) ----

export const FieldOptionSchema = z
  .object({ value: z.string().trim().min(1).max(200), label: z.string().trim().min(1).max(200) })
  .meta({ id: 'FieldOption' });

export const FieldValidationSchema = z
  .object({
    /** text, longtext, lookup: the whole value must match (≤ 200 chars, no nested quantifiers). */
    regex: z.string().min(1).max(200).optional(),
    minLength: z.number().int().min(0).max(20000).optional(),
    maxLength: z.number().int().min(1).max(20000).optional(),
    /** number, money: numbers; date: `YYYY-MM-DD`; datetime: ISO 8601. Inclusive. */
    min: z.union([z.number(), z.string()]).optional(),
    max: z.union([z.number(), z.string()]).optional(),
    /** number, money: most fraction digits (money defaults to 2). */
    decimals: z.number().int().min(0).max(6).optional(),
    /** enum: allowed values, in display order. */
    options: z.array(FieldOptionSchema).max(500).optional(),
    /** money: ISO 4217 currency of the field. */
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    /** lookup (Phase 16): the connector that resolves values; not used in Phase 4. */
    lookup: z.object({ connector: z.string().min(1).max(100), entity: z.string().max(100).optional() }).optional(),
  })
  .strict()
  .meta({ id: 'FieldValidation' });
export type FieldValidation = z.infer<typeof FieldValidationSchema>;

/** Opaque JSON object reserved for PIPE (classification rules, extraction hints; Phase 9). */
const ReservedJsonSchema = z.record(z.string(), z.unknown());

export const TemplateFieldSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    label: z.string(),
    type: TemplateFieldTypeSchema,
    required: z.boolean(),
    multi: z.boolean(),
    validation: FieldValidationSchema,
    defaultValue: FieldValueSchema,
    help: z.string().nullable(),
    searchable: z.boolean(),
    /** 0-based display order among the template's fields (retired fields included). */
    position: z.number().int(),
    /** Retired fields keep their values (read-only) and are not offered in forms (D-21). */
    retired: z.boolean(),
    /** Some document has a value for this field: its key and type are frozen, it can only be retired. */
    inUse: z.boolean(),
    extractionHints: ReservedJsonSchema.nullable(),
  })
  .meta({ id: 'TemplateField' });
export type TemplateField = z.infer<typeof TemplateFieldSchema>;

export const TemplateSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    docType: z.string().nullable(),
    status: TemplateStatusSchema,
    /** Ordered by `position`; retired fields included (flagged). */
    fields: z.array(TemplateFieldSchema),
    /** Some document uses the template (it cannot be deleted, only retired). */
    inUse: z.boolean(),
    classificationRules: ReservedJsonSchema.nullable(),
    extractionHints: ReservedJsonSchema.nullable(),
    createdAt: dateTime(),
    updatedAt: dateTime(),
    /** `ETag: W/"<rowVersion>"`; every template or field change bumps it. */
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Template' });
export type Template = z.infer<typeof TemplateSchema>;

export const TemplateSummarySchema = TemplateSchema.pick({ id: true, key: true, name: true, description: true, docType: true, status: true, updatedAt: true })
  .extend({ fieldCount: z.number().int() })
  .meta({ id: 'TemplateSummary' });
export type TemplateSummary = z.infer<typeof TemplateSummarySchema>;

export const TemplateListPageSchema = cursorPage(TemplateSummarySchema).meta({ id: 'TemplateListPage' });
export type TemplateListPage = z.infer<typeof TemplateListPageSchema>;

/** `GET /templates`: `status` other than `active` needs `admin.templates` (`all` = every status). */
export const TemplateListQuerySchema = PageQuerySchema.extend({
  status: z.enum(['active', 'draft', 'retired', 'all']).default('active'),
  /** Name contains (case-insensitive). */
  q: z.string().trim().min(1).max(100).optional(),
});
export type TemplateListQuery = z.infer<typeof TemplateListQuerySchema>;

export const CreateTemplateFieldSchema = z
  .object({
    /** Derived from the label when absent (`Invoice no` → `invoice_no`). Unique in the template; frozen once used. */
    key: MetadataKeySchema.optional(),
    label: z.string().trim().min(1).max(200),
    type: TemplateFieldTypeSchema,
    required: z.boolean().default(false),
    multi: z.boolean().default(false),
    validation: FieldValidationSchema.default({}),
    defaultValue: FieldValueSchema.optional(),
    help: z.string().trim().max(1000).nullable().optional(),
    searchable: z.boolean().default(true),
    /** Insert at this position (default: last). */
    position: z.number().int().min(0).optional(),
    extractionHints: ReservedJsonSchema.nullable().optional(),
  })
  .meta({ id: 'CreateTemplateField' });
export type CreateTemplateField = z.infer<typeof CreateTemplateFieldSchema>;

export const CreateTemplateSchema = z
  .object({
    /** Derived from the name when absent. Unique in the tenant; never changes (D-21: a breaking change = a new key). */
    key: MetadataKeySchema.optional(),
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).nullable().optional(),
    docType: z.string().trim().max(100).nullable().optional(),
    status: z.enum(['draft', 'active']).default('active'),
    /** Fields in display order. */
    fields: z.array(CreateTemplateFieldSchema).max(200).default([]),
    classificationRules: ReservedJsonSchema.nullable().optional(),
    extractionHints: ReservedJsonSchema.nullable().optional(),
  })
  .meta({ id: 'CreateTemplate' });
export type CreateTemplate = z.infer<typeof CreateTemplateSchema>;

/** `PATCH /templates/{id}` (If-Match). */
export const UpdateTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    docType: z.string().trim().max(100).nullable().optional(),
    /** draft → active → retired → active. A template in use cannot go back to draft. */
    status: TemplateStatusSchema.optional(),
    /** New field order: these field ids first, in this order; fields not listed keep their relative order after them. */
    fieldOrder: z.array(z.uuid()).max(200).optional(),
    classificationRules: ReservedJsonSchema.nullable().optional(),
    extractionHints: ReservedJsonSchema.nullable().optional(),
  })
  .meta({ id: 'UpdateTemplate' });
export type UpdateTemplate = z.infer<typeof UpdateTemplateSchema>;

/**
 * `PATCH /templates/{id}/fields/{fieldId}` (If-Match = the template ETag). `type`, `multi` and `key` can change only
 * while the field is not in use (D-21: additive changes); retire it instead (`retired: true`).
 */
export const UpdateTemplateFieldSchema = z
  .object({
    key: MetadataKeySchema.optional(),
    label: z.string().trim().min(1).max(200).optional(),
    type: TemplateFieldTypeSchema.optional(),
    required: z.boolean().optional(),
    multi: z.boolean().optional(),
    validation: FieldValidationSchema.optional(),
    defaultValue: FieldValueSchema.optional(),
    help: z.string().trim().max(1000).nullable().optional(),
    searchable: z.boolean().optional(),
    retired: z.boolean().optional(),
    position: z.number().int().min(0).optional(),
    extractionHints: ReservedJsonSchema.nullable().optional(),
  })
  .meta({ id: 'UpdateTemplateField' });
export type UpdateTemplateField = z.infer<typeof UpdateTemplateFieldSchema>;

export const TemplateIdParamSchema = z.object({ id: z.uuid() });
export const TemplateFieldParamSchema = z.object({ id: z.uuid(), fieldId: z.uuid() });

// ---- document metadata (T4.02) ----

export const TagSchema = z
  .object({ id: z.uuid(), name: z.string(), color: z.string().nullable() })
  .meta({ id: 'Tag' });
export type Tag = z.infer<typeof TagSchema>;

export const ValueSourceSchema = z.enum(['user', 'extraction', 'import', 'lookup', 'review']).meta({ id: 'ValueSource' });
export type ValueSource = z.infer<typeof ValueSourceSchema>;

export const ValueProvenanceSchema = z
  .object({ source: ValueSourceSchema, confidence: z.number().min(0).max(1).nullable() })
  .meta({ id: 'ValueProvenance' });
export type ValueProvenance = z.infer<typeof ValueProvenanceSchema>;

export const DocumentMetadataSchema = z
  .object({
    documentId: z.uuid(),
    template: TemplateRefSchema.nullable(),
    /** By field key; every active field of the template is present (null = no value); retired fields with a value too. */
    values: z.record(z.string(), FieldValueSchema),
    /**
     * Where each non-null value came from (T9.21), by field key: `user` (typed in a form), `extraction` (read by the
     * pipeline; `confidence` 0..1), `review` (confirmed or corrected in the review workbench), `import` or `lookup`.
     * `confidence` is null when not applicable. Keys without a value are absent.
     */
    provenance: z.record(z.string(), ValueProvenanceSchema),
    tags: z.array(TagSchema),
    /** Users referenced by `user` fields (display names for the ids in `values`). */
    users: z.array(UserSummarySchema),
    /** Last metadata or template change (null = never). */
    updatedAt: dateTime().nullable(),
    updatedBy: UserSummarySchema.nullable(),
    /** `ETag: W/"<metadataVersion>"` of the metadata (separate from the document's rowVersion). */
    metadataVersion: z.number().int(),
  })
  .meta({ id: 'DocumentMetadata' });
export type DocumentMetadata = z.infer<typeof DocumentMetadataSchema>;

/**
 * Metadata as it was when a version was created (T6.xx, version compare): the current metadata with every later
 * metadata, template and tag change from the audit trail undone. `values` only holds the fields of that template.
 */
export const VersionMetadataSchema = DocumentMetadataSchema.omit({ provenance: true }).extend({
  versionNo: z.number().int(),
  /** Creation time of the version: the instant the metadata is rebuilt for. */
  asOf: dateTime(),
  /** Always true: rebuilt from the audit history (changes made before audit existed for the document are not undone). */
  reconstructed: z.boolean(),
  /** Display label of every key in `values`, from that version's template (keys of deleted fields map to themselves). */
  fieldLabels: z.record(z.string(), z.string()),
}).meta({ id: 'VersionMetadata' });
export type VersionMetadata = z.infer<typeof VersionMetadataSchema>;

/** `PUT /documents/{id}/metadata` (If-Match): the whole set of values; an absent key means "no value". */
export const UpdateMetadataSchema = z.object({ values: MetadataValuesSchema }).meta({ id: 'UpdateMetadata' });
export type UpdateMetadata = z.infer<typeof UpdateMetadataSchema>;

/**
 * `PUT /documents/{id}/template` (If-Match = metadata ETag). Values of the old template move to the new one by
 * `mapping` (old key → new key, null = drop); without a mapping entry, a field with the same key and type moves.
 * Other values are dropped (still in the history). `values` sets or overrides values of the new template.
 * `required` is not enforced here (only on `PUT …/metadata`). `templateId: null` removes the template.
 */
export const ChangeTemplateSchema = z
  .object({
    templateId: z.uuid().nullable(),
    mapping: z.record(MetadataKeySchema, MetadataKeySchema.nullable()).optional(),
    values: MetadataValuesSchema.optional(),
  })
  .meta({ id: 'ChangeTemplate' });
export type ChangeTemplate = z.infer<typeof ChangeTemplateSchema>;

/** One field error of a 422 `METADATA_INVALID` (in `Problem.errors`). */
export const FIELD_ERROR_CODES = [
  'required',
  'type',
  'pattern',
  'min',
  'max',
  'min_length',
  'max_length',
  'option',
  'decimals',
  'currency',
  'too_many',
  'unknown_field',
  'retired',
  'unknown_user',
] as const;

// ---- history (T4.05) ----

export const MetadataChangeSchema = z
  .object({
    /** Field key, or `template` / `tags` / `links` (a link added or removed: `"<type>: <document name>"`). */
    field: z.string(),
    label: z.string(),
    /** Field type of `before` / `after` (null for `template` and `tags`). */
    type: TemplateFieldTypeSchema.nullable(),
    before: z.unknown(),
    after: z.unknown(),
  })
  .meta({ id: 'MetadataChange' });
export type MetadataChange = z.infer<typeof MetadataChangeSchema>;

export const METADATA_HISTORY_ACTIONS = [
  'document.metadata_updated',
  'document.template_changed',
  'document.tags_changed',
  'document.link_added',
  'document.link_removed',
] as const;

export const MetadataHistoryEntrySchema = z
  .object({
    /** Audit event id. */
    id: z.string(),
    occurredAt: dateTime(),
    action: z.enum(METADATA_HISTORY_ACTIONS),
    actor: UserSummarySchema.nullable(),
    changes: z.array(MetadataChangeSchema),
  })
  .meta({ id: 'MetadataHistoryEntry' });
export type MetadataHistoryEntry = z.infer<typeof MetadataHistoryEntrySchema>;

export const MetadataHistoryPageSchema = z
  .object({
    items: z.array(MetadataHistoryEntrySchema),
    nextCursor: z.string().nullable(),
    /** Users referenced by `user` field values in the page. */
    users: z.array(UserSummarySchema),
  })
  .meta({ id: 'MetadataHistoryPage' });
export type MetadataHistoryPage = z.infer<typeof MetadataHistoryPageSchema>;

export const MetadataHistoryQuerySchema = PageQuerySchema;

// ---- tags (T4.03) ----

export const TagNameSchema = z.string().trim().min(1).max(64).regex(/^[^,]+$/, 'no commas');

export const TagListQuerySchema = z.object({
  /** Prefix (case-insensitive); names containing it follow the prefix matches. Absent = first tags by name. */
  q: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type TagListQuery = z.infer<typeof TagListQuerySchema>;

export const TagListSchema = z.object({ items: z.array(TagSchema) }).meta({ id: 'TagList' });
export type TagList = z.infer<typeof TagListSchema>;

export const CreateTagSchema = z
  .object({ name: TagNameSchema, color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional() })
  .meta({ id: 'CreateTag' });
export type CreateTag = z.infer<typeof CreateTagSchema>;

/** `PUT /documents/{id}/tags`: the whole set, by name (unknown names are created). */
export const SetDocumentTagsSchema = z.object({ tags: z.array(TagNameSchema).max(50) }).meta({ id: 'SetDocumentTags' });
export type SetDocumentTags = z.infer<typeof SetDocumentTagsSchema>;

export const DocumentTagsSchema = z.object({ tags: z.array(TagSchema) }).meta({ id: 'DocumentTags' });
export type DocumentTags = z.infer<typeof DocumentTagsSchema>;

// ---- links (T4.04) ----

/** D-21: CONC's link types plus `reply_to`. `related` is symmetric. */
export const LINK_TYPES = ['related', 'reference', 'supersedes', 'attachment_of', 'reply_to', 'email_parent'] as const;
export const LinkTypeSchema = z.enum(LINK_TYPES).meta({ id: 'LinkType' });
export type LinkType = z.infer<typeof LinkTypeSchema>;

export const LinkedDocumentSchema = z
  .object({ id: z.uuid(), name: z.string(), status: DocumentStatusSchema, mime: z.string().nullable(), folderId: z.uuid(), rights: RightsSchema })
  .meta({ id: 'LinkedDocument' });

export const DocumentLinkSchema = z
  .object({
    id: z.uuid(),
    type: LinkTypeSchema,
    /** `outgoing`: this document → `document` (e.g. this supersedes it); `incoming`: `document` → this one. */
    direction: z.enum(['outgoing', 'incoming']),
    document: LinkedDocumentSchema,
    createdBy: UserSummarySchema,
    createdAt: dateTime(),
  })
  .meta({ id: 'DocumentLink' });
export type DocumentLink = z.infer<typeof DocumentLinkSchema>;

export const DocumentLinksSchema = z.object({ items: z.array(DocumentLinkSchema) }).meta({ id: 'DocumentLinks' });
export type DocumentLinks = z.infer<typeof DocumentLinksSchema>;

export const CreateDocumentLinkSchema = z
  .object({ targetId: z.uuid(), type: LinkTypeSchema })
  .meta({ id: 'CreateDocumentLink' });
export type CreateDocumentLink = z.infer<typeof CreateDocumentLinkSchema>;

export const DocumentLinkParamSchema = z.object({ id: z.uuid(), linkId: z.uuid() });
