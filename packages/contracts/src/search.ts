/**
 * Search (T5.04, T5.05; docs/planning/phase5-interfaces.md §2-§4). The query language is `@dms/domain/search-query`.
 * Every result, count and facet is computed with the caller's rights (ACL in SQL); a saved search always runs with
 * the rights of whoever runs it.
 */
import { z } from 'zod';
import { DocumentListItemSchema } from './file-operations.js';
import { UserSummarySchema } from './iam.js';
import { TemplateFieldTypeSchema } from './metadata.js';
import { DocumentStatusSchema } from './phase1/index.js';
import { PrincipalSchema } from './principals.js';
import { TemplateRefSchema } from './template-ref.js';

export const SEARCH_SORTS = ['relevance', 'name', '-name', 'modified', '-modified', 'created', '-created'] as const;
export const SearchSortSchema = z.enum(SEARCH_SORTS).meta({ id: 'SearchSort' });
export type SearchSort = z.infer<typeof SearchSortSchema>;

export const MODIFIED_BUCKETS = ['7d', '30d', '365d', 'older'] as const;
export const ModifiedBucketSchema = z.enum(MODIFIED_BUCKETS).meta({ id: 'ModifiedBucket' });
export type ModifiedBucket = z.infer<typeof ModifiedBucketSchema>;

export const SEARCH_MAX_LIMIT = 100;
export const SEARCH_DEFAULT_LIMIT = 20;

/** Facet selections, ANDed with `q`; the values of one facet are ORed. */
export const SearchFiltersSchema = z
  .object({
    template: z.array(z.uuid()).max(50).optional(),
    tag: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    status: z.array(DocumentStatusSchema).max(20).optional(),
    author: z.array(z.uuid()).max(50).optional(),
    modified: ModifiedBucketSchema.optional(),
    /** Template field facet values (equality), by field key. */
    fields: z.record(z.string().max(63), z.array(z.string().max(500)).max(50)).optional(),
  })
  .meta({ id: 'SearchFilters' });
export type SearchFilters = z.infer<typeof SearchFiltersSchema>;

const searchBase = {
  q: z.string().max(1000).optional(),
  /** Scope: the folder and its whole subtree (404 when the caller cannot read it). */
  folderId: z.uuid().optional(),
  filters: SearchFiltersSchema.optional(),
  /** Every bare word also matches fuzzily (the "Fuzzy" switch). */
  fuzzy: z.boolean().optional(),
  /** Default: relevance when the query has text terms, else -modified. */
  sort: SearchSortSchema.optional(),
  facets: z.boolean().optional(),
};

/** A saved search's query: a search request without paging. */
export const SavedSearchQuerySchema = z.object(searchBase).meta({ id: 'SavedSearchQuery' });
export type SavedSearchQuery = z.infer<typeof SavedSearchQuerySchema>;

export const SearchRequestSchema = z
  .object({
    ...searchBase,
    cursor: z.string().max(200).optional(),
    limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
  })
  .meta({ id: 'SearchRequest' });
export type SearchRequest = z.infer<typeof SearchRequestSchema>;

const csv = <T extends z.ZodType<unknown, string>>(item: T, max: number) =>
  z
    .string()
    .max(4000)
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(item).max(max));
const bool = z.enum(['true', 'false']).transform((v) => v === 'true');

/** `GET /search`: the same as {@link SearchRequestSchema} in query parameters (lists comma-separated). */
export const SearchQueryParamsSchema = z.object({
  q: z.string().max(1000).optional(),
  folderId: z.uuid().optional(),
  template: csv(z.uuid(), 50).optional(),
  tag: csv(z.string().max(64), 50).optional(),
  status: csv(DocumentStatusSchema, 20).optional(),
  author: csv(z.uuid(), 50).optional(),
  modified: ModifiedBucketSchema.optional(),
  fuzzy: bool.optional(),
  sort: SearchSortSchema.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(SEARCH_MAX_LIMIT).optional(),
  facets: bool.optional(),
});
export type SearchQueryParams = z.infer<typeof SearchQueryParamsSchema>;

export const SearchHitFieldSchema = z
  .object({ key: z.string(), label: z.string(), type: TemplateFieldTypeSchema, value: z.unknown() })
  .meta({ id: 'SearchHitField' });

/** A result row: the D-16 list fields plus what search shows. */
export const SearchHitDocumentSchema = DocumentListItemSchema.extend({
  createdAt: z.iso.datetime({ offset: true }),
  createdBy: UserSummarySchema.nullable(),
  template: TemplateRefSchema.nullable(),
  tags: z.array(z.string()),
  /** Up to 4 searchable template fields that have a value. */
  fields: z.array(SearchHitFieldSchema),
}).meta({ id: 'SearchHitDocument' });
export type SearchHitDocument = z.infer<typeof SearchHitDocumentSchema>;

export const SearchHighlightSchema = z
  .object({
    field: z.string(),
    /** 1-based page of a content highlight. */
    page: z.number().int().nullable(),
    /** HTML-escaped text; `<mark>…</mark>` is the only markup. */
    snippet: z.string(),
  })
  .meta({ id: 'SearchHighlight' });
export type SearchHighlight = z.infer<typeof SearchHighlightSchema>;

export const SearchHitSchema = z
  .object({
    document: SearchHitDocumentSchema,
    score: z.number(),
    /** Best page for the text terms; null when the document matched on metadata only. */
    hitPage: z.number().int().nullable(),
    highlights: z.array(SearchHighlightSchema),
  })
  .meta({ id: 'SearchHit' });
export type SearchHit = z.infer<typeof SearchHitSchema>;

export const FacetValueSchema = z.object({ value: z.string(), label: z.string(), count: z.number().int() }).meta({ id: 'FacetValue' });
export type FacetValue = z.infer<typeof FacetValueSchema>;

export const SearchFacetsSchema = z
  .object({
    template: z.array(FacetValueSchema),
    tag: z.array(FacetValueSchema),
    status: z.array(FacetValueSchema),
    author: z.array(FacetValueSchema),
    modified: z.array(FacetValueSchema),
    /** Template field facets: only when the result set has one template (or one is selected). */
    fields: z.array(z.object({ key: z.string(), label: z.string(), type: TemplateFieldTypeSchema, values: z.array(FacetValueSchema) })),
  })
  .meta({ id: 'SearchFacets' });
export type SearchFacets = z.infer<typeof SearchFacetsSchema>;

export const SearchResponseSchema = z
  .object({
    items: z.array(SearchHitSchema),
    nextCursor: z.string().nullable(),
    /** Matches the caller can see; exact up to 10,000. */
    totalEstimate: z.number().int(),
    totalExact: z.boolean(),
    facets: SearchFacetsSchema.nullable(),
    /** The parsed query (`ast` is a `@dms/domain/search-query` SearchNode). */
    query: z.object({ q: z.string(), ast: z.unknown().nullable() }),
    tookMs: z.number().int(),
  })
  .meta({ id: 'SearchResponse' });
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

export const SuggestQuerySchema = z.object({
  q: z.string().max(200).default(''),
  limit: z.coerce.number().int().min(1).max(20).default(8),
});
export type SuggestQuery = z.infer<typeof SuggestQuerySchema>;

export const SuggestionSchema = z
  .object({
    kind: z.enum(['document', 'tag', 'field', 'value']),
    label: z.string(),
    /** Text to put in the search box. */
    insert: z.string(),
    documentId: z.uuid().optional(),
  })
  .meta({ id: 'Suggestion' });
export type Suggestion = z.infer<typeof SuggestionSchema>;

export const SearchSuggestionsSchema = z.object({ items: z.array(SuggestionSchema) }).meta({ id: 'SearchSuggestions' });
export type SearchSuggestions = z.infer<typeof SearchSuggestionsSchema>;

export const ReindexAcceptedSchema = z.object({ queued: z.boolean() }).meta({ id: 'ReindexAccepted' });
export type ReindexAccepted = z.infer<typeof ReindexAcceptedSchema>;

// ---- saved searches (T5.05) ----

export const SavedSearchShareSchema = z
  .object({ principalType: z.enum(['user', 'group']), principalId: z.uuid() })
  .meta({ id: 'SavedSearchShare' });
export type SavedSearchShare = z.infer<typeof SavedSearchShareSchema>;

export const SavedSearchSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    query: SavedSearchQuerySchema,
    owner: UserSummarySchema,
    /** The caller owns it (may edit, share and delete). */
    mine: z.boolean(),
    sharedWith: z.array(PrincipalSchema),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'SavedSearch' });
export type SavedSearch = z.infer<typeof SavedSearchSchema>;

export const SavedSearchListSchema = z.object({ items: z.array(SavedSearchSchema) }).meta({ id: 'SavedSearchList' });
export type SavedSearchList = z.infer<typeof SavedSearchListSchema>;

export const SavedSearchListQuerySchema = z.object({ scope: z.enum(['all', 'mine', 'shared']).default('all') });
export type SavedSearchListQuery = z.infer<typeof SavedSearchListQuerySchema>;

export const CreateSavedSearchSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    query: SavedSearchQuerySchema,
    sharedWith: z.array(SavedSearchShareSchema).max(100).optional(),
  })
  .meta({ id: 'CreateSavedSearch' });
export type CreateSavedSearch = z.infer<typeof CreateSavedSearchSchema>;

export const UpdateSavedSearchSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    query: SavedSearchQuerySchema.optional(),
    /** Replaces the list. */
    sharedWith: z.array(SavedSearchShareSchema).max(100).optional(),
  })
  .meta({ id: 'UpdateSavedSearch' });
export type UpdateSavedSearch = z.infer<typeof UpdateSavedSearchSchema>;

export const RunSavedSearchSchema = z
  .object({ cursor: z.string().max(200).optional(), limit: z.number().int().min(1).max(SEARCH_MAX_LIMIT).optional() })
  .meta({ id: 'RunSavedSearch' });
export type RunSavedSearch = z.infer<typeof RunSavedSearchSchema>;

export const SavedSearchIdParamSchema = z.object({ id: z.uuid() });
