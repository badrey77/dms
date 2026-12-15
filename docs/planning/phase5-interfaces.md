# Phase 5 interfaces (Search, Invite user, Admin folders)

Status: **integrated on `phase-5`** (CORE T5.01–T5.08, T5.90; UI T5.40–T5.45). `packages/contracts/openapi.json` is
the contract for HTTP shapes; the Zod sources are `packages/contracts/src/search.ts` (search, suggest, saved
searches) and `admin-phase5.ts` (invitations, admin folders). The query language is pure TS in **`@dms/domain/search-query`** (`parseSearchQuery`,
`formatSearchQuery`), so the web app's QueryInput can parse, highlight and rebuild exactly what the server runs.

Sections: §1 query language, §2 search API, §3 suggest, §4 saved searches, §5 indexing (outbox relay, consumers,
projection, reindex), §6 invite user, §7 admin folders, §8 errors, §9 audit, §10 demo data, §11 known gaps,
§12 web app (screens, URL state, the api-client adapter).

## 0. Coordination rules

- **Migrations.** CORE uses `0019`–`0029` (Phase 5: `0019_outbox_consumers.sql`, `0020_search.sql`,
  `0021_saved_search_invitation.sql`). PIPE keeps `0030`+.
- Names below (paths, operationIds, schema ids) are what the UI builds against; they only change with this doc.
- New error codes (§8): `SEARCH_QUERY_INVALID` (400), `EMAIL_TAKEN` (409), `EXTERNAL_IDP_MANAGED` (422).
- Every mutating route has `@Audited(...)`; every new route is tenant-scoped (404 on another tenant's ids).

## 1. Query language (`@dms/domain/search-query`, T5.03)

```
query      := or
or         := and ( "OR" and )*
and        := unary ( ["AND"] unary )*          -- juxtaposition is AND
unary      := ("NOT" | "-") unary | primary
primary    := "(" or ")" | [field ":"] value
value      := phrase | range | comparison | word ["~"] | word "*"
phrase     := '"' … '"'                          -- \" and \\ escape inside
range      := ("[" | "{") bound "TO" bound ("]" | "}")   -- [ ] inclusive, { } exclusive, bound "*" = open
comparison := (">" | ">=" | "<" | "<=") word     -- only after field:
field      := [A-Za-z][A-Za-z0-9_]*              -- case-insensitive (lowercased)
```

- `AND`, `OR`, `NOT`, `TO` are operators only in upper case; `and`/`or` are plain words.
- `word~` is **fuzzy** (pg_trgm similarity ≥ 0.45 on name, tags and text field values); `word*` is a **prefix**.
- Limits: 1,000 characters, 50 terms, nesting depth 10. Empty `q` = match everything (filters still apply).
- `parseSearchQuery(q)` returns `{ok: true, ast}` or `{ok: false, error: {message, offset}}`; it never throws.
  `formatSearchQuery(ast)` gives back a canonical string (round-trips through the parser).

```ts
type SearchNode =
  | { type: 'and'; children: SearchNode[] }
  | { type: 'or'; children: SearchNode[] }
  | { type: 'not'; child: SearchNode }
  | { type: 'term'; field: string | null; value: string; fuzzy?: true; prefix?: true }
  | { type: 'phrase'; field: string | null; value: string }
  | { type: 'range'; field: string; from: string | null; to: string | null; fromInclusive: boolean; toInclusive: boolean };
```

### 1.1 Fields

| Field | Matches | Values |
|---|---|---|
| (none) | full text: name (weight A), tags (A), template field values (B), page text (C) | words, phrases, `~`, `*` |
| `name` | the document name | words / phrase / `~` / `*` |
| `text`, `content` | page text only | words / phrase / `*` |
| `tag`, `tags` | a tag (case-insensitive equality; `*` prefix) | tag name |
| `template`, `type` | the template, by key or name (case-insensitive) | `invoice`, `"Invoice"` |
| `status` | document status | `active`, `filed`, … |
| `author` | the creator, by email, display name or user id | `alice@acme.test` |
| `created`, `modified` (`updated`) | dates | `2026-11-02`, ranges, `>2026-01-01` |
| `<field key>` | a template field (any template that has this key) | per type below |

Template fields (the field's `searchable` flag must be true): `text`/`longtext`/`lookup`/`enum` → case-insensitive
equality (`*` prefix, `~` fuzzy); `number`/`money` → equality or range on the number (money = amount);
`date`/`datetime` → equality (a `datetime` matches the whole day) or range; `boolean` → `true`/`false`;
`user` → the user's email, display name or id. An unknown field, or a range on a text field, is
`400 SEARCH_QUERY_INVALID`.

Demo step 2: `vendor:"Acme SA" amount:[1000 TO 5000]`. Step 3: `acmee~`.

## 2. Search API (T5.04)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /search?q=&folderId=&template=&tag=&status=&author=&modified=&fuzzy=&sort=&cursor=&limit=&facets=` | `searchDocuments` | authenticated | 200 `SearchResponse` |
| `POST /search` | `searchDocumentsPost` | authenticated | 200 `SearchResponse` (body `SearchRequest`) |

```ts
SearchRequest = {
  q?: string,                         // §1; or…
  folderId?: uuid,                    // scope: the folder and its whole subtree (404 if not readable)
  filters?: {                         // facet selections, ANDed with q (values of one facet are ORed)
    template?: uuid[], tag?: string[], status?: DocumentStatus[], author?: uuid[],
    modified?: '7d' | '30d' | '365d' | 'older',
    fields?: Record<fieldKey, string[]>,      // template field facet values (equality)
  },
  fuzzy?: boolean,                    // every bare word also matches fuzzily (the "Fuzzy" switch)
  sort?: 'relevance' | 'name' | '-name' | 'modified' | '-modified' | 'created' | '-created',  // default relevance (with text), else -modified
  cursor?: string, limit?: 1..100 (20), facets?: boolean (true),
}
SearchResponse = {
  items: SearchHit[], nextCursor: string | null,
  totalEstimate: number,              // visible matches; exact up to 10,000, then "10000+"
  totalExact: boolean,
  facets: SearchFacets | null,
  query: { q: string, ast: SearchNode | null },
  tookMs: number,
}
SearchHit = {
  document: SearchHitDocument,        // id, name, folderId, folderPath ('/Acme Corp/Finance/Invoices 2026'), status, mime, pageCount,
                                      // versionNo, createdAt, updatedAt, createdBy: UserSummary|null, template: TemplateRef|null,
                                      // tags: string[], fields: {key, label, type, value}[] (up to 4 searchable fields with a value),
                                      // rights: Right[] (after overlays)
  score: number,
  hitPage: number | null,             // best page for the text terms (null: matched on metadata only)
  highlights: { field: 'name' | 'content' | 'tags' | string /* field key */, page: number | null, snippet: string }[],
}
SearchFacets = {
  template: FacetValue[], tag: FacetValue[], status: FacetValue[], author: FacetValue[], modified: FacetValue[],
  fields: { key, label, type, values: FacetValue[] }[],   // only when exactly one template is selected or matched
}
FacetValue = { value: string, label: string, count: number }
```

- **ACL in SQL.** Every result, `totalEstimate` and every facet count are computed from the same SQL set: documents
  whose **live** `acl_id` is in the caller's `readable_acl_ids` (READ_META), not trashed, in a live folder, and — for
  documents still in capture — only for their uploader or `capture.review` holders. The same rule as `GET /documents`.
  Workflow grants and break-glass grants do not widen search (D-24).
- **Snippets** are HTML-escaped text with `<mark>…</mark>` around hits (nothing else is markup). `hitPage` and
  `highlights[].page` are 1-based; the viewer opens that page with Find prefilled (the client computes boxes from
  `GET …/pages/{n}/text` word boxes).
- **Facets** count the current result set (conjunctive). Template-field facets (`text`, `enum`, `boolean`,
  `lookup` fields, top 20 values) appear when the result set has one template (or one is selected).
- Cursor: opaque, valid for the same request only (changing `q`/filters/sort restarts at the first page).
- Performance: ACL filter `acl_id = any(…)` (leakproof, uses `(tenant_id, acl_id)`), then the FTS match. Forced RLS
  stops `@@`/`%` from being index conditions (they are not leakproof), so the match is a filter over the caller's
  readable documents; see §11.

## 3. Suggest (T5.04)

`GET /search/suggest?q=&limit=1..20 (8)` (`suggestSearch`, authenticated) → `SearchSuggestions {items: Suggestion[]}`:

```ts
Suggestion = { kind: 'document' | 'tag' | 'field' | 'value', label: string, insert: string, documentId?: uuid }
```

- `q` without `:` → field keys starting with it (`insert: "vendor:"`), tags (`tag:paid`), and readable documents whose
  name matches (prefix or trigram, ACL-filtered like search; `insert` is the name, `documentId` set).
- `q` = `field:prefix` → values of that field among the caller's readable documents (`vendor:"Acme SA"`), or tags.

## 4. Saved searches (T5.05)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /saved-searches?scope=all\|mine\|shared` | `listSavedSearches` | authenticated | 200 `SavedSearchList {items}` by name |
| `POST /saved-searches` | `createSavedSearch` | authenticated | 201 `SavedSearch` + `ETag` |
| `GET /saved-searches/{id}` | `getSavedSearch` | owner or sharee | 200 `SavedSearch` + `ETag` |
| `PATCH /saved-searches/{id}` | `updateSavedSearch` | owner; `If-Match` optional (412 when stale) | 200 `SavedSearch` |
| `DELETE /saved-searches/{id}` | `deleteSavedSearch` | owner | 204 |
| `POST /saved-searches/{id}/run` | `runSavedSearch` | owner or sharee | 200 `SearchResponse` (body `{cursor?, limit?}`) |

```ts
SavedSearch = { id, name, query: SavedSearchQuery /* SearchRequest without cursor */, owner: UserSummary, mine: boolean,
                sharedWith: Principal[] /* users and groups */, createdAt, updatedAt, rowVersion }
CreateSavedSearch = { name (1..200), query: SavedSearchQuery, sharedWith?: {principalType: 'user'|'group', principalId}[] (≤ 100) }
UpdateSavedSearch = { name?, query?, sharedWith? }   // sharedWith replaces the list
```

- Visible = own + shared with the caller directly or through one of the caller's groups; anything else is 404. A
  sharee gets 403 `FORBIDDEN` on PATCH/DELETE. Name unique per owner (case-insensitive) → 409 `NAME_CONFLICT`.
- **A saved search always runs with the caller's rights**: `run` (and the UI re-running `query` through `POST /search`)
  applies the caller's `readable_acl_ids`; nothing about the owner's rights is stored.

## 5. Indexing (T5.01, T5.02)

### 5.1 Outbox relay and consumers (`@dms/events`, worker)

- `outbox_event` insert fires `NOTIFY dms_outbox` (statement trigger, empty payload). The worker's **relay**
  (`OutboxRelay`, role `dms_relay`, BYPASSRLS, cross-tenant) wakes on it, or every second, claims up to 200 unpublished
  rows `FOR UPDATE SKIP LOCKED` in `seq` order, sends one pg-boss job per subscribed consumer **in the same
  transaction** (`consumer.<name>`, tenantId from the event; no singletonKey: duplicates are dropped by `processed_event`), and sets `published_at`.
- Consumers (`registerConsumer(name, types, handler)`) run in the event's tenant. `processed_event (tenant_id,
  consumer, event_id)` dedupes redelivery. Failures retry 5 times with backoff, then go to the dead-letter queue
  `consumer.dlq`. Published outbox rows are pruned after 7 days (daily, by the relay), `processed_event` after 7 days
  (daily, per tenant).
- Env: `DATABASE_URL_RELAY` (default `postgres://dms_relay:dms_relay@localhost:5432/dms`; compose sets it for the worker).

### 5.2 Search consumer (`search`) and projection

| Event | Effect |
|---|---|
| `document.captured`, `…filed`, `…activated`, `…processing_*`, `…review_required`, `…trashed`, `…restored`, `…renamed`, `…moved`, `…version_created`, `…locked`, `…unlocked`, `…record_declared`, `…disposed`, `…metadata_updated`, `…template_changed`, `…tags_changed` | re-project the document (metadata only; page text is re-read when the current version changed) |
| `document.text_extracted` (OCR text arrives through the same event; `rendition.created` is not consumed) | rebuild `search_page` for the version, then the document's `tsv` |
| `folder.moved`, `folder.renamed`, `folder.trashed`, `folder.restored` | re-project `folder_path` of the subtree's documents (set-based) |
| `acl.reassigned` | re-project `acl_id` of the resource / subtree (set-based) |
| `acl.changed`, `membership.changed` | nothing (readable ACL ids are computed live) |

Tables (forced RLS, `tenant_id` first):
- `search_document (tenant_id, id = document id, folder_id, folder_path ltree, acl_id, status, created_by, template_id,
  name, tags text[], fields jsonb, meta_text, tsv tsvector, version_id, version_no, mime, page_count, content_chars,
  content_truncated, text_version_id, doc_created_at, doc_updated_at, indexed_at)`.
  `tsv = A(name, tags) ‖ B(searchable field values) ‖ C(page text, first 500,000 characters)`, text search
  configuration `dms_search` (`simple` + `unaccent`).
- `search_page (tenant_id, id, document_id, version_id, page_no, text, tsv)` (≤ 100,000 characters per page): hit page
  and `ts_headline` snippets.
- `POST /admin/search/reindex` (`reindexSearch`, permission `admin.pipeline`) → 202 `{queued: true}`; the worker job
  `search.reindex` re-projects every document of the tenant in batches of 200 and removes orphans.
- Live indexing: a rename is searchable within ~1–2 s (relay wake-up + consumer poll 0.5 s); the demo checks < 5 s.

## 6. Invite user (T5.07)

`POST /users/invitations` (`inviteUser`, permission `admin.users`) → 201 `Invitation`:

```ts
InviteUser = { email, displayName?: string, roleIds?: uuid[], groupIds?: uuid[] }   // ≤ 50 roles, ≤ 100 groups
Invitation = { user: AdminUser, emailSent: boolean, expiresAt: string }
```

1. 422 `EXTERNAL_IDP_MANAGED` when the tenant signs users in through an external identity provider (an enabled
   `tenant_idp` of kind `oidc`/`saml`, e.g. globex's "Globex SSO"): its users are managed in that IdP and provisioned
   at first login. 422 rather than 409: the request is valid, the tenant's configuration forbids it; retrying never
   helps.
2. 409 `EMAIL_TAKEN` when a user of the tenant (app row) or of the realm (Keycloak) has that email.
3. Creates the Keycloak user in realm `t-<slug>` (username = email, enabled, `emailVerified: true`, required action
   `UPDATE_PASSWORD`), adds it to the Keycloak groups of the requested **idp** groups (so the `groups` claim carries
   them), and sends Keycloak's execute-actions email (`UPDATE_PASSWORD`, `client_id=dms-web`, redirect to the tenant
   origin, valid 72 h) through the realm SMTP (Mailpit in dev, already in the realm template).
4. Pre-provisions the app `user` row (`oidc_subject` = the Keycloak user id = the future token `sub`, `invited_at`,
   `invited_by`, `last_login_at` null) with the roles (`user_role`) and groups (`group_member`, local and idp), emits
   `user.provisioned {source: 'invite'}` and `membership.changed`, audits `user.invited`. JIT login
   (`UsersService.upsertFromIdentity`) matches `(tenant_id, oidc_subject)` and attaches to the same row; the group sync
   keeps idp groups that the claim carries and never touches local groups.
5. If Keycloak fails after the user was created, the Keycloak user is deleted again (no half invitations); 503
   `SERVICE_UNAVAILABLE` when Keycloak is unreachable. `emailSent: false` (still 201) when only the email failed;
   the admin can retry with the same email after deleting nothing (the 409 path then applies) — see §11.

## 7. Admin folders (T5.08)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /admin/folders` | `listAdminFolders` | `admin.acls` | 200 `AdminFolderTree` |
| `POST /admin/folders/{id}/take-ownership` | `takeFolderOwnership` | `admin.acls` | 200 `ResourceAcl` (the folder's new ACL) + `ETag` |

```ts
AdminFolderTree = { items: AdminFolder[], truncated: boolean }      // every live folder, ordered by ltree path; ≤ 5,000
AdminFolder = { id, parentId, name, path /* display path from the root: '/Acme Corp/Finance/Invoices 2026' */,
                depth /* ltree level: root 1 */, inherited: boolean, aclId, aclName: string | null,
                entries: AclEntry[] /* {principal: {type, id, displayName, …}, rights, preset} */,
                adminCanRead: boolean /* the caller holds readMeta there */,
                callerRights: Right[] /* the caller's effective rights through the ACL; [] = no admin access */ }
TakeOwnership = { reason: string (3..500) }
```

- The tree lists folders the caller **cannot read** (names and permissions only; never documents or counts).
- Take ownership: the folder gets an **Owner** entry for the **Administrator** role (`admin`), merged into its
  entries. An inheriting folder first breaks inheritance (its inherited entries are copied); a named/shared ACL is
  copied (the other users of that ACL are unaffected); the folder's inheriting subtree follows. Emits `acl.changed` or
  `acl.reassigned`, flushes the ACL caches (NOTIFY `acl_cache`), audits **`folder.ownership_taken`** with
  `{severity: 'high', reason, before, after}`. Taking ownership of a folder the admins already own is a no-op (200,
  still audited).

## 8. Errors

`400 SEARCH_QUERY_INVALID` (new): `detail` = the parser message, `errors[0] = {path: 'q', code: 'query_syntax' |
'unknown_field' | 'bad_value', message, offset?}`. `409 EMAIL_TAKEN` (new). `422 EXTERNAL_IDP_MANAGED` (new).
Others: 400 `VALIDATION_FAILED`, 403 `PERMISSION_REQUIRED` / `FORBIDDEN`, 404 `NOT_FOUND`, 409 `NAME_CONFLICT`,
412 `VERSION_CONFLICT`, 503 `SERVICE_UNAVAILABLE`.

## 9. Audit actions (new)

`search.executed` (one row per search request: `{q, folderId, filters, total, resultIds (≤ 100)}`; suggest is not
audited), `saved_search.created|updated|deleted`, `search.reindex_requested`, `user.invited`
(`{email, roles, groups, emailSent}`), `folder.ownership_taken` (`severity: 'high'`).

## 10. Demo data (`pnpm demo:phase5`, T5.90)

See `docs/demo/phase-5.md`.

## 11. Known gaps

- FTS uses one configuration (`simple` + `unaccent`) for every tenant: no stemming. The per-tenant language
  (D-37) is a later setting.
- Forced RLS keeps `@@` and trigram operators from being index conditions (they are not LEAKPROOF), so a search
  scans the caller's readable documents of the tenant. Measured on the demo seed in §5; at 100k+ documents per tenant
  the exits are the OpenSearch adapter or marking `ts_match_vq` LEAKPROOF (superuser, infra).
- Fuzzy (`~`) covers name, tags and text field values, not page text. A fuzzy hit's name highlight marks the words
  within edit distance 1 (2 for terms over 5 letters) of the term; it has no page highlight.
- Names are indexed both as the text parser tokenizes them and split into words like the query side, so "report"
  finds "report.pdf" and "INV-5001" finds "INV-5001.pdf".
- Facets are conjunctive (counts within the current results).
- Highlights with a page number come from page text only; tag and field matches are highlighted without a page.
- Field facets of a template are a second query per template filter.
- Cursor is an offset `{o, h}` (h = hash of the request; another request's cursor is 400 `VALIDATION_FAILED`).
- Implementation notes: `SearchHitDocument` = `DocumentListItem` + createdAt, createdBy, template, tags, fields;
  the contract suite is exported as `@dms/search/contract`; `KEYCLOAK_ADMIN_URL` (optional) overrides the Keycloak
  admin base URL for invitations; take-ownership edits the folder's own ACL in place (`mode: in_place`) or copies a
  shared/inherited ACL and reassigns the folder (`mode: copied`); `POST /admin/search/reindex` creates the queue
  before sending (pg-boss must be installed, i.e. the worker ran once).

## 12. Web app (T5.40–T5.45)

Screens: `/search` (S10: QueryInput with chips, facets, snippets, preview pane, scope "Search in…"),
`/search/saved` (S11), the top-bar global search (`/` focuses it unless typing in a field), Admin → Users → **Invite
user**, Admin → **Folders** (`admin.acls`) with **Take ownership…**.

**api-client.** `packages/api-client/src/phase5/api.ts` calls the operations above with the generated wire types and
adapts them (`phase5/wire.ts`) to the view shapes of `phase5/types.ts` (named `SearchResultItem`, `SearchState`,
`FacetFilters`, `SavedSearchItem`, `AdminFolderRow`, … so they do not clash with the generated `SearchHit`,
`SavedSearch`, `AdminFolder`). The MSW mocks (`mocks/phase5.ts`, sample `dms.mock.sample=phase5`) speak the wire
shapes, so mock e2e runs go through the same adapter.

| View | Wire (§2–§7) |
|---|---|
| S10 URL `/search?q=&folder=&f.<key>=<v>…&sort=&preview=` | `GET /search` (`template`, `tag`, `author`, `status` comma-separated, `modified`); `POST /search` when a `f.field.<key>` filter is set or a value contains a comma |
| facet keys `template`, `tags`, `author`, `modified` (single), `status`, `field.<key>` | `filters.template/tag/author/modified/status/fields[key]`; `SearchFacets` object → ordered groups, zero counts hidden unless selected |
| sort `relevance` / `modified` (newest first) / `name` | omitted (server default) / `-modified` / `name` |
| hit `{id, name, folderPath, fields[{key,label,value: string}] (≤ 3), highlights[{page, snippet}]}` | `SearchHit.document` + `highlights`: snippets HTML-unescaped to text (the UI splits on the literal `<mark>`/`</mark>` and renders text nodes only); content highlights first, `hitPage` leading |
| opening a hit | `/documents/{id}?page=<first highlight page>&find=<first marked text>` |
| suggestion `{kind: document\|query, text, detail}` | `document` → `label` + `documentId`; `tag`/`field`/`value` → `query` with `text = insert`, `detail = label` |
| saved search `{query: {q, folderId, filters, sort}, sharedWith[{type, id, displayName}], mine}` | `SavedSearch` (`query` mapped like S10's URL; shares sent as `{principalType, principalId}`); a saved search is run by opening S10 with its query (the caller's rights) |
| invite → the new user, listed **Active** | `201 Invitation` → `.user` (pre-provisioned active; the first sign-in attaches the identity). `409 EMAIL_TAKEN` shown on the email field; `422 EXTERNAL_IDP_MANAGED` shown as a banner |
| folder row `{path '/HR/Private' (root '/'), depth (root 0), inheritedFrom, entries, callerRights}`, tree order with children by name | `AdminFolder` (root segment stripped from `path`, `inheritedFrom` = nearest non-inheriting ancestor); `callerRights` empty → "No admin access" → **Take ownership…** (reason required) → Permissions dialog from the returned `ResourceAcl` |

Known gaps (UI): no field-name/value autocomplete inside the QueryInput (the top bar suggests), no "Advanced" form
builder, no filter box in long facet lists, the `/` shortcut cannot be turned off yet (SC 2.1.4), Admin → Folders
is an indented grid rather than an expandable tree, and there is no "Invited" status (an invited user is active
until disabled; the invitation email's link expires after 72 h).
