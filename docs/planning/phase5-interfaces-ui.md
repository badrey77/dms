# Phase 5 interfaces assumed by the UI stream (T5.40–T5.45)

Status: **assumptions**. The UI stream built these screens while CORE built T5.04–T5.08 in parallel, without access to
CORE's branch. Names follow MASTER_PLAN §3.5 and the Phase 5 table. Integration should check each row below against
`openapi.json` and either regenerate the client or change this doc and the adapter in
`packages/api-client/src/phase5/`.

- Client: `packages/api-client/src/phase5/{types,api,query}.ts` (hand-typed, exported from `@dms/api-client`).
- Mocks: `packages/api-client/src/mocks/phase5.ts`, seed `dms.mock.sample=phase5` (`mocks/world.ts`, `seedPhase5`).
- All routes are under `/api/v1`, use problem+json errors and the CSRF header on mutations, like earlier phases.

## 1. Search (T5.04)

### `GET /search`

| Param | Meaning |
|---|---|
| `q` | Query language (T5.03): `word`, `"phrase"`, `word~` (fuzzy), `field:value`, `field:"quoted value"`, `field:[a TO b]` (inclusive; `{a TO b}` exclusive; `*` open), `field:>n` `>=` `<` `<=` |
| `folderId` | Scope: the folder and its whole subtree. 404 when the caller cannot read the folder |
| `f.<facetKey>` | Facet filter, **repeated** per ticked value (`f.tags=paid&f.tags=q4`). OR inside a facet, AND between facets |
| `sort` | `relevance` (default), `modified` (newest first), `name` |
| `cursor`, `limit` | Cursor paging (limit default 20) |

`POST /search` takes the same request as a JSON body `{q, folderId, filters: {key: string[]}, sort, cursor, limit}` and
returns the same page (the UI only uses GET).

```ts
SearchResultPage = { items: SearchHit[], nextCursor: string|null, totalEstimate: number, facets: SearchFacet[] }
SearchHit = {
  id, name, folderId, folderPath /* "/Finance/Invoices 2026" */, mime, pageCount, status,
  template: TemplateRef|null, tags: string[],          // tag names
  fields: [{key, label, value /* formatted string */}], // the template's first non-empty fields (≤ 3)
  updatedAt, score,
  highlights: [{ page: number|null, snippet: string }], // page = 1-based full-text hit page; null = name/tags/fields
}
SearchFacet = { key, label, kind: 'multi'|'single', values: [{value, label, count, selected}] }
```

- **Snippets**: plain text with the literal markers `<mark>` and `</mark>` (`ts_headline` `StartSel=<mark>,
  StopSel=</mark>`). The UI splits on those two strings and renders text nodes only: anything else in the snippet (for
  example `<img …>` in a document's text) is shown as text, never parsed as HTML. CORE does **not** need to
  HTML-escape the text, but must not use other markers.
- **Opening a hit**: the UI opens `/documents/{id}?page=<first highlight page>&find=<first marked text>`, so the viewer's
  Find (substring search over the page text layer) lands on the hit. With fuzzy queries the marked text is the matched
  word ("Acme"), not the query ("acmee").
- **Facets** the UI labels (falls back to `label` for others): `template` (Document type; value = template key),
  `tags` (value = tag name), `author` (value = user id), `modified` (`single`: `7d`, `30d`, `365d`). Template fields as
  `field.<key>` are welcome; the UI renders any facet generically. Counts are **disjunctive** (each facet's counts apply
  the other facets' filters, not its own) and never include documents the caller cannot read. Selected values are
  returned even with count 0.
- `totalEstimate` drives the announced count ("12 results").

### `GET /search/suggest?q=&limit=`

```ts
SearchSuggestions = { items: [{ kind: 'document'|'query', text, detail: string|null, documentId: string|null }] }
```
`query` = a query to run (a word completion, `tag:paid`, `vendor:"Acme SA"`; `detail` says what it is). `document` =
a document by name (`detail` = folder path; picking it opens the document). ACL-filtered like search.

## 2. Saved searches (T5.05)

| Method + path | Notes |
|---|---|
| `GET /saved-searches?limit=` | The caller's own **and** those shared with them (directly or through a group) → `{items, nextCursor}` |
| `POST /saved-searches` | `{name, query, sharedWith?: [{type: 'user'|'group', id}]}` → 201 `SavedSearch`; 409 `NAME_CONFLICT` for a duplicate name of the same owner (case-insensitive); 400 `VALIDATION_FAILED` |
| `GET /saved-searches/{id}` | 404 when not visible |
| `PATCH /saved-searches/{id}` | Owner only (403 otherwise): `{name?, sharedWith?}` (the share list is replaced) |
| `DELETE /saved-searches/{id}` | Owner only → 204 |

```ts
SavedSearchQuery = { q, folderId: string|null, filters: Record<string, string[]>, sort: 'relevance'|'modified'|'name' }
SavedSearch = { id, name, query: SavedSearchQuery, owner: UserSummary,
                sharedWith: [{type: 'user'|'group', id, displayName}], mine: boolean, createdAt, updatedAt }
```
Running = opening S10 with the stored query (`/search?q=&folder=&f.*=&sort=`), so it runs with the caller's rights. No
`/run` endpoint is needed.

## 3. Invitations (T5.07)

`POST /users/invitations` (`admin.users`): `{email, displayName, roleIds: uuid[], groupIds: uuid[]}` →
**201** the `AdminUser` with **`status: "invited"`** (a new value of the user status; the generated union only has
`active | disabled` today, the UI reads it through `InvitedUser`). 409 when a user with that email exists (UI shows it
inline on the email field whatever the `code`; the mock uses `USER_EXISTS`). 400 `VALIDATION_FAILED` with
`errors[].path` `email` / `displayName` / `roleIds` / `groupIds`.

- The invited user appears in `GET /users` (status Invited) and in `GET /principals` (so access can be granted before
  the first sign-in). Deactivate is offered for invited users like for active ones.
- The dialog lists groups from **`GET /groups`** (`admin.users`, generated `GroupPage`; not exported from the api-client
  index, so `listGroupOptions` calls it directly) and roles from `GET /roles`.

## 4. Admin folders (T5.08)

`GET /admin/folders` (`admin.acls`) → `{items: AdminFolder[]}`: **every** folder of the tenant (trashed excluded), in
tree order (depth-first, children by name), including the ones the caller cannot read.

```ts
AdminFolder = {
  id, parentId: string|null, name, path /* "/" for the root, "/HR/Private" */, depth /* 0 = root */,
  inherited: boolean, inheritedFrom: {id, path}|null,
  entries: [{ principal: Principal, rights: Right[] }],   // effective entries (own or inherited)
  callerRights: Right[],                                  // [] = "No admin access"
}
```

`POST /admin/folders/{id}/take-ownership` (`admin.acls`) `{reason}` → 200 the updated `AdminFolder`; 400
`VALIDATION_FAILED` for a blank reason; 404 unknown folder. It copies the inherited entries when needed (break
inheritance) and gives the Administrator role Owner. Audited high severity with the reason (the demo spec looks for an
audit row whose action matches `/ownership/` and whose `details` contain the reason; it skips the check if
`GET /audit` is not allowed).

UI: "No admin access" = `callerRights` empty → **Take ownership…** (reason required) and then the Permissions dialog
opens; otherwise **Permissions…** (existing dialog, `GET/PUT /folders/{id}/acl`) and **Open** (Browse).

## 5. Web app

- Routes: `/search` (S10), `/search/saved` (S11), `/admin/folders` (nav item "Folders" with `admin.acls`).
- S10 URL: `/search?q=&folder=<id>&f.<key>=<value>…&sort=&preview=<documentId>`.
- Top bar: global search combobox (`/` focuses it unless typing in a field; Enter = S10 for the typed text).
- Admin → Users: **Invite user** dialog.
- The query tokenizer (`parseQuery` / `serializeQuery` in `phase5/query.ts`) only splits the text into chips; CORE's
  parser stays authoritative. Free text and chips are joined with spaces (AND).

## 6. Mock world (`dms.mock.sample=phase5`)

Phase 4 seed plus: "Finance / Invoices 2026" with 18 invoices (`INV-5001.pdf` … ; vendors Acme SA, Globex Ltd,
Initech Inc; amounts 450–12,500 EUR; tags paid / unpaid / q1 / q3 / q4 / urgent) using an active "Invoice" template
(`invoice_no`, `vendor`, `amount` money, `date`); `INV-3990.pdf` in Finance / Archive; `Vendor list.pdf`; HR documents;
"HR / Private" (ACL: hr group Owner only) with two documents. About 31 searchable documents. Page 1 of every invoice
names its vendor; page 2+ says "Payment is due within 30 days…" (full-text hits on page 2).

## 7. Known gaps (UI)

- No autocomplete of field names / values inside the QueryInput (the top bar suggests completions; ui.md §3.3 asks for
  both); no "Advanced" form builder.
- Facet "filter box" for long lists is not built (Show more / fewer is).
- The `/` shortcut cannot be turned off yet (SC 2.1.4 asks for it; no preference exists).
- Admin → Folders is a grid in tree order (indented), not an expandable tree.
- The mock login page does not list invited users (the real first sign-in is covered by the demo spec only).
