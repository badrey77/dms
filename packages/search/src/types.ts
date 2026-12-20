/**
 * SearchProvider port (T5.02/T5.04/T5.06, backend-core §3.6, CONC §2.5). Core compiles the user's query
 * (`@dms/domain/search-query` AST) into a provider-neutral predicate tree ({@link Pred}) with every name already
 * resolved (templates, users, field kinds), and passes the caller's visibility. Providers never decide who may see
 * what: they apply {@link SearchVisibility} to results, counts and facets alike.
 */

/** The caller's visibility (computed by core per request). */
export interface SearchVisibility {
  /** ACL ids on which the caller holds READ_META (`readable_acl_ids`). */
  readableAclIds: readonly string[];
  userId: string;
  /** `capture.review` holders also see documents still in capture; everyone else only their own uploads. */
  seesCapture: boolean;
  /**
   * ACL ids on which the caller holds VIEW_UNREDACTED. For a redacted document the caller matches (and gets snippets from) the
   * original text only when the document's ACL is in this list; everybody else only sees the redacted text. Absent = none.
   */
  unredactedAclIds?: readonly string[];
}

export type FieldKind = 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'user';

export interface Bound {
  value: string;
  inclusive: boolean;
}

/** Normalised range: number strings, `YYYY-MM-DD` dates, ISO timestamps. */
export interface RangeBounds {
  lower: Bound | null;
  upper: Bound | null;
}

export type TextMode = 'word' | 'phrase' | 'prefix';

export type Pred =
  | { k: 'and' | 'or'; children: Pred[] }
  | { k: 'not'; child: Pred }
  | { k: 'all' }
  | { k: 'none' }
  /** Full text. `all` = name, tags, fields, page text (document tsvector); `name`; `content` = page text only. */
  | { k: 'text'; scope: 'all' | 'name' | 'content'; mode: TextMode; value: string }
  /** Trigram similarity on name, tags and text field values. */
  | { k: 'fuzzy'; value: string }
  | { k: 'tag'; value: string; prefix?: boolean }
  | { k: 'template'; ids: string[] }
  | { k: 'status'; values: string[] }
  | { k: 'author'; ids: string[] }
  | { k: 'date'; column: 'created' | 'modified'; range: RangeBounds }
  | { k: 'field'; key: string; kind: FieldKind; op: 'eq'; values: string[] }
  | { k: 'field'; key: string; kind: 'text'; op: 'prefix' | 'fuzzy'; value: string }
  | { k: 'field'; key: string; kind: FieldKind; op: 'range'; range: RangeBounds };

/** A text term for ranking and highlighting (positive terms of the query). */
export interface RankTerm {
  mode: TextMode;
  value: string;
}

export type SearchSort = 'relevance' | 'name' | '-name' | 'modified' | '-modified' | 'created' | '-created';

export type ModifiedBucket = '7d' | '30d' | '365d' | 'older';

export interface ProviderSearchRequest {
  pred: Pred;
  visibility: SearchVisibility;
  /** ltree path of the scope folder: results in it and its subtree. */
  scopePath?: string | null;
  rank: RankTerm[];
  /** Terms used with `~` (rank boost). */
  fuzzy: string[];
  sort: SearchSort;
  offset: number;
  limit: number;
  facets: boolean;
  /** Field facets to count (text/enum/boolean template fields). */
  facetFields?: { key: string; kind: FieldKind }[];
}

export interface ProviderHighlight {
  field: 'name' | 'content';
  page: number | null;
  /** Escaped HTML with <mark>…</mark>. */
  snippet: string;
}

export interface ProviderHit {
  documentId: string;
  score: number;
  hitPage: number | null;
  highlights: ProviderHighlight[];
  /** From the projection, for display. */
  templateId: string | null;
  tags: string[];
  fields: Record<string, (string | number | boolean)[]>;
}

export interface FacetCount {
  value: string;
  count: number;
}

export interface ProviderFacets {
  template: FacetCount[];
  tag: FacetCount[];
  status: FacetCount[];
  author: FacetCount[];
  modified: FacetCount[];
  fields: { key: string; values: FacetCount[] }[];
}

export interface ProviderSearchResult {
  hits: ProviderHit[];
  total: number;
  facets: ProviderFacets | null;
}

/** What the indexer writes per document (built by core from the repository and metadata services). */
export interface SearchDocProjection {
  documentId: string;
  folderId: string;
  folderPath: string;
  aclId: string;
  status: string;
  createdBy: string | null;
  templateId: string | null;
  name: string;
  tags: string[];
  /** Searchable field values by key (typed: strings, numbers, booleans). */
  fields: Record<string, (string | number | boolean)[]>;
  /** Text of searchable text-like field values (weight B). */
  fieldText: string;
  versionId: string | null;
  versionNo: number | null;
  mime: string | null;
  pageCount: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SearchPageText {
  pageNo: number;
  text: string;
}

/** Placement of a document (folder move, ACL reassignment, status). */
export interface SearchPlacement {
  documentId: string;
  folderId: string;
  folderPath: string;
  aclId: string;
  status: string;
}

export interface SuggestRequest {
  visibility: SearchVisibility;
  prefix: string;
  limit: number;
}

/**
 * The port. Every method runs in the caller's tenant transaction (`trx` is the provider's own handle type: a
 * Kysely transaction for Postgres; an OpenSearch adapter ignores it).
 */
export interface SearchProvider<TTx = unknown> {
  search(trx: TTx, req: ProviderSearchRequest): Promise<ProviderSearchResult>;
  /** Documents whose name starts with or resembles `prefix`, visible to the caller. */
  suggestDocuments(trx: TTx, req: SuggestRequest): Promise<{ documentId: string; name: string }[]>;
  /** Distinct values of a field among visible documents, starting with `prefix`. */
  suggestFieldValues(trx: TTx, req: SuggestRequest & { key: string }): Promise<string[]>;

  /** Insert or replace the projection; keeps the page text unless `pages` is given. */
  /**
   * `pages`: the page text a caller WITHOUT VIEW_UNREDACTED may search (the text of the version). For a redacted document
   * (Phase 11) that is the text of the redacted copy (empty until the copy exists) and `original` carries the original text,
   * which only VIEW_UNREDACTED holders match. Without `original` the document is not redacted. Without `pages` the stored page
   * text is kept (both variants).
   */
  upsert(trx: TTx, doc: SearchDocProjection, pages?: { versionId: string; pages: SearchPageText[]; original?: SearchPageText[] }): Promise<void>;
  remove(trx: TTx, documentId: string): Promise<void>;
  updatePlacement(trx: TTx, rows: SearchPlacement[]): Promise<void>;
  /** The version whose page text is indexed (null: none), so the indexer can skip unchanged content. */
  indexedTextVersion(trx: TTx, documentId: string): Promise<string | null | undefined>;
  /** Ids of projected documents (reindex orphan sweep), after `afterId`, by id. */
  listIds(trx: TTx, afterId: string | null, limit: number): Promise<string[]>;
}
