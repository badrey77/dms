/**
 * Phase 5 wire shapes, hand-typed while CORE builds T5.04–T5.08 in parallel. Every shape here is an assumption,
 * recorded in docs/planning/phase5-interfaces-ui.md so integration can align it with `openapi.json`.
 */
import type { AdminUser, Principal, PrincipalType, TemplateRef, UserSummary } from '../generated/model';
import type { Right } from '../phase2/types';

/* ------------------------------------------------------------------ search (T5.04) */

/** Sort orders of `GET /search` (`relevance` is the default). */
export const SEARCH_SORTS = ['relevance', 'modified', 'name'] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Facet filters: facet key → selected values (sent as repeated `f.<key>=<value>` query parameters). */
export type SearchFilters = Record<string, string[]>;

/** What a search asks for; the URL of S10 and a saved search's `query` hold exactly this. */
export interface SearchRequest {
  /** Query language (T5.03): text, "phrase", field:value, field:[a TO b], field:>n, word~. */
  q: string;
  /** Folder scope: the folder and its whole subtree. */
  folderId?: string | null;
  filters?: SearchFilters;
  sort?: SearchSort;
  cursor?: string | null;
  limit?: number;
}

/**
 * One highlight: `snippet` is plain text where the matches are wrapped in the literal markers `<mark>` and
 * `</mark>` (`ts_headline` StartSel / StopSel). Everything else is text: the UI never injects it as HTML.
 * `page` = the 1-based page of a full-text hit; null when the match is in the name, tags or fields.
 */
export interface SearchHighlight {
  page: number | null;
  snippet: string;
}

/** A field shown under a result (the template's first fields, formatted by the server). */
export interface SearchHitField {
  key: string;
  label: string;
  value: string;
}

export interface SearchHit {
  /** Document id. */
  id: string;
  name: string;
  folderId: string;
  /** Folder path, e.g. `/Finance/Invoices 2026`. */
  folderPath: string;
  mime: string | null;
  pageCount: number | null;
  status: string;
  template: TemplateRef | null;
  tags: string[];
  fields: SearchHitField[];
  updatedAt: string;
  /** Higher = better; only meaningful within one response. */
  score: number;
  highlights: SearchHighlight[];
}

export interface SearchFacetValue {
  value: string;
  label: string;
  /** Matching documents the caller can read, with the other facets' filters applied (never counts hidden ones). */
  count: number;
  selected: boolean;
}

export interface SearchFacet {
  /** Filter key (`template`, `tags`, `author`, `modified`, or `field.<key>` for template fields). */
  key: string;
  label: string;
  /** `multi` = OR between ticked values (checkboxes); `single` = one value at a time (radios). */
  kind: 'multi' | 'single';
  values: SearchFacetValue[];
}

export interface SearchResultPage {
  items: SearchHit[];
  nextCursor: string | null;
  /** Estimated number of matches the caller can read. */
  totalEstimate: number;
  facets: SearchFacet[];
}

/** `GET /search/suggest?q=`: documents by name and query completions (tags, field values). */
export interface SearchSuggestion {
  kind: 'document' | 'query';
  /** For `query`: the query to run. For `document`: the document's name. */
  text: string;
  /** Secondary line (folder path, or what the completion is, e.g. "Tag"). */
  detail: string | null;
  documentId: string | null;
}

export interface SearchSuggestions {
  items: SearchSuggestion[];
}

/* ------------------------------------------------------------------ saved searches (T5.05) */

/** The stored query of a saved search (same as S10's URL state, without paging). */
export interface SavedSearchQuery {
  q: string;
  folderId: string | null;
  filters: SearchFilters;
  sort: SearchSort;
}

export interface SavedSearchShare {
  type: Extract<PrincipalType, 'user' | 'group'>;
  id: string;
  displayName: string;
}

export interface SavedSearch {
  id: string;
  name: string;
  query: SavedSearchQuery;
  owner: UserSummary;
  /** Users and groups it is shared with (read and run only; they run it with their own rights). */
  sharedWith: SavedSearchShare[];
  /** True when the caller owns it (rename, share, delete). */
  mine: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SavedSearchPage {
  items: SavedSearch[];
  nextCursor: string | null;
}

export interface SavedSearchShareInput {
  type: 'user' | 'group';
  id: string;
}

export interface CreateSavedSearch {
  name: string;
  query: SavedSearchQuery;
  sharedWith?: SavedSearchShareInput[];
}

export interface UpdateSavedSearch {
  name?: string;
  sharedWith?: SavedSearchShareInput[];
}

/** Principals the share picker may offer (users and groups only). */
export const isSharePrincipal = (p: Pick<Principal, 'type'>): p is Pick<Principal, 'type'> & { type: 'user' | 'group' } =>
  p.type === 'user' || p.type === 'group';

/* ------------------------------------------------------------------ invitations (T5.07) */

export interface CreateInvitation {
  email: string;
  displayName: string;
  roleIds: string[];
  groupIds: string[];
}

/** User statuses once invitations exist: `invited` until the first sign-in. */
export type UserStatusWithInvite = AdminUser['status'] | 'invited';

/** `POST /users/invitations` → 201 with the pre-provisioned user (`status: invited`). */
export type InvitedUser = Omit<AdminUser, 'status'> & { status: UserStatusWithInvite };

/* ------------------------------------------------------------------ admin folders (T5.08) */

export interface AdminFolderEntry {
  principal: Principal;
  rights: Right[];
}

export interface AdminFolder {
  id: string;
  parentId: string | null;
  name: string;
  /** `/` for the root, `/Finance/Invoices 2026` below it. */
  path: string;
  /** 0 for the root. */
  depth: number;
  /** True when the folder has no ACL of its own and inherits `inheritedFrom`'s. */
  inherited: boolean;
  inheritedFrom: { id: string; path: string } | null;
  /** The effective ACL entries (its own, or the inherited ones). */
  entries: AdminFolderEntry[];
  /** The caller's own rights on the folder; empty = "No admin access" (take ownership to get in). */
  callerRights: Right[];
}

export interface AdminFolderList {
  items: AdminFolder[];
}

export interface TakeOwnership {
  reason: string;
}
