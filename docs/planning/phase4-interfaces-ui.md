# Phase 4 — UI stream: assumed interfaces (T4.40–T4.42)

> **Status: assumptions.** CORE builds T4.01–T4.05 in parallel and the UI could not see its branch. Everything below is what the web app, the hand-typed client (`packages/api-client/src/phase4/`) and the MSW mocks (`packages/api-client/src/mocks/phase4.ts`) use. Integration should diff this file against CORE's contract and then rename, regenerate (Orval) or adapt. Every client function is a thin wrapper, so one place changes per endpoint.

Conventions are unchanged from Phases 1–3:
- base `/api/v1`;
- BFF cookie plus `X-CSRF-Token` on mutations;
- RFC 9457 `problem+json` with a stable `code`, and field errors in `errors[{path, code?, message}]`;
- ETag `W/"<row_version>"`;
- `If-Match` required on PUT (428 without it, 412 `VERSION_CONFLICT` on a mismatch).

## 1. Endpoints

| Client function | Method and path | Body → response | Rights | Errors the UI handles |
|---|---|---|---|---|
| `listTemplates({includeRetired})` | `GET /templates?includeRetired=true` | → `{items: TemplateSummary[]}` sorted by name; active only by default | any signed-in user (the picker needs it) | — |
| `getTemplate(id)` | `GET /templates/{id}` | → `Template` + `ETag` | any signed-in user | 404 |
| `createTemplate(body)` | `POST /templates` | `CreateTemplateRequest` → 201 `Template` + `ETag` | `admin.templates` | 403 `PERMISSION_REQUIRED`, 409 `TEMPLATE_KEY_TAKEN` (with `errors[{path:'key'}]`), 422 `VALIDATION_FAILED` |
| `updateTemplate(id, body, etag)` | `PUT /templates/{id}` + `If-Match` | `UpdateTemplateRequest` (whole definition) → `Template` + `ETag` | `admin.templates` | 412, 422 `TEMPLATE_CHANGE_NOT_ADDITIVE` / `VALIDATION_FAILED` with paths `fields[i].<prop>` |
| `getDocumentMetadata(id)` | `GET /documents/{id}/metadata` | → `DocumentMetadata` + `ETag` (the **document's** row version) | readMeta (else 404) | 404 |
| `putDocumentMetadata(id, {values}, etag)` | `PUT /documents/{id}/metadata` + `If-Match` | `{values}` → `DocumentMetadata` + new `ETag` | editMeta | 412, 422 `VALIDATION_FAILED` with paths `values.<key>`, 409 `NO_TEMPLATE`, 428 |
| `changeDocumentTemplate(id, {templateId, mapping}, etag)` | `PUT /documents/{id}/template` + `If-Match` | → `DocumentMetadata` + new `ETag` | editMeta | 412, 422 (unknown or retired template, `mapping.<newKey>` with `TYPE_MISMATCH`) |
| `getMetadataHistory(id, {cursor, limit})` | `GET /documents/{id}/metadata/history?cursor=&limit=` | → `{items: MetadataHistoryEntry[], nextCursor}` newest first | readMeta | — |
| `searchTags(q)` | `GET /tags?q=&limit=20` | → `{items: Tag[]}`; name contains `q` (case-insensitive); prefix matches first, then most used | any signed-in user | — |
| `createTag(name)` | `POST /tags {name}` | → 201 `Tag`; **an existing name (case-insensitive) answers 200 with that tag** | any signed-in user (assumption: may need editMeta somewhere) | 422 (empty, > 64 chars) |
| `putDocumentTags(id, {tagIds}, etag)` | `PUT /documents/{id}/tags` + `If-Match` | → `DocumentMetadata` + new `ETag` | editMeta | 412 (the UI replays the add or remove once on the fresh set), 422 `UNKNOWN_TAG` |
| `listDocumentLinks(id)` | `GET /documents/{id}/links` | → `{items: DocumentLink[]}`, both directions; links whose other end the caller cannot read are **left out** | readMeta | — |
| `createDocumentLink(id, {targetId, type})` | `POST /documents/{id}/links` | → 201 `DocumentLink` (direction `outgoing`) | editMeta on this document, readMeta on the target (else 404) | 409 `LINK_EXISTS`, 422 `SELF_LINK` / invalid type |
| `deleteDocumentLink(id, linkId)` | `DELETE /documents/{id}/links/{linkId}` | → 204 | editMeta (and read on the other end) | 404 |
| `searchDocumentsByName(q)` | `GET /documents?q=&limit=20` | → `{items: [{id, name, mime, folderPath}]}`; name contains `q`, ACL-filtered, not trashed | — | — |

Notes:
- **Metadata ETag = document ETag.** Metadata, tags and template writes bump `document.row_version` (D-22). After each write the UI refreshes the cached document, so rename and check-in keep a valid `If-Match`. If CORE gives metadata its own version instead, nothing in the UI changes: it always uses the ETag of the last metadata response.
- **Links have no If-Match.** They are rows, not part of the document row. CORE may still choose to bump the document row version on a link write.
- **`GET /documents?q=`** stands in until search (Phase 5). If CORE prefers `GET /documents?name=` or `GET /search/suggest`, only `searchDocumentsByName` changes.
- **The tag write is a separate endpoint.** `PUT /documents/{id}/metadata` does not carry tags; its response does include `tags`, so one query feeds the whole tab.

## 2. Shapes (`packages/api-client/src/phase4/types.ts`)

```ts
type FieldType = 'text' | 'number' | 'money' | 'date' | 'datetime' | 'boolean' | 'enum' | 'lookup' | 'user'; // D-21
interface FieldValidation { regex?: string|null; min?: number|null; max?: number|null; enum?: string[]|null; currency?: string|null }
interface TemplateField {
  id: string; key: string; label: string; type: FieldType;
  required: boolean; multi: boolean; multiline: boolean;
  description: string|null; validation: FieldValidation;
  sortOrder: number; retired: boolean; inUse?: boolean;
}
interface Template {
  id: string; key: string; name: string; description: string|null; status: 'active'|'retired';
  fields: TemplateField[]; documentCount: number; rowVersion: number; createdAt: string; updatedAt: string;
}
interface TemplateSummary { id; key; name; description; status; fieldCount; documentCount; updatedAt }
interface TemplateFieldInput { id?: string; key; label; type; required; multi; multiline; description; validation; retired } // array order = sortOrder
interface CreateTemplateRequest { key; name; description; fields: TemplateFieldInput[] }
interface UpdateTemplateRequest { name; description; status; fields: TemplateFieldInput[] } // whole definition

type MoneyValue = { amount: string /* decimal, up to 4 places */; currency: string /* ISO 4217 */ };
type PrincipalValue = { id: string; displayName: string }; // displayName filled on reads, ignored on writes
type MetadataValue = string | number | boolean | MoneyValue | PrincipalValue | Array<…> | null;
// text, lookup, enum → string; date → 'YYYY-MM-DD'; datetime → ISO 8601 UTC; number → number; boolean → boolean;
// multi fields → array; null or missing = no value.
interface DocumentMetadata {
  documentId: string;
  template: { id; key; name; fields: TemplateField[] } | null;   // full field list: one call renders the form
  values: Record<fieldKey, MetadataValue>;
  tags: Tag[];
  rowVersion: number; updatedAt: string; updatedBy: UserSummary|null;
}
interface ChangeTemplateRequest { templateId: string|null; mapping: Record<newFieldKey, oldFieldKey> }
interface Tag { id: string; name: string; usageCount?: number }
type LinkType = 'related' | 'reference' | 'attachment_of' | 'supersedes' | 'email_parent' | 'reply_to'; // CONC + reply_to (D-21)
interface DocumentLink {
  id; type: LinkType; direction: 'outgoing'|'incoming';
  document: { id; name; mime }; createdAt; createdBy: UserSummary|null;
}
interface MetadataHistoryEntry {
  id; at; actor: UserSummary|null;
  action: 'metadata.updated'|'template.changed'|'tags.changed'|'link.created'|'link.deleted';
  changes: Array<{ field: string /* key, or $template | $tags | $links */; label: string; before: MetadataValue; after: MetadataValue }>;
}
```

Notes:
- **Values are keyed by field key**, not field id. Keys are unique per template and immutable (D-21).
- **Long text and multi-select are flags, not types.** Long text is `text` with `multiline`, and multi-select is `enum` with `multi`, which keeps the D-21 type list as it is.
- **`lookup` in Phase 4.** It renders as a text input with optional static suggestions from `validation.enum`; connector lookups come with integrations.
- **`user` fields.** The picker uses `GET /principals?q=` (Phase 2) and keeps users only.
- **History `label`.** It is the field label at the time of the change; the UI formats before and after values with the current field types when it knows the key.

## 3. Validation the UI mirrors

The client (`@dms/ui` `validateField`) and the mock server check the same rules, so the 422 should match them:
- **Required.** An empty string, an empty array or null counts as no value. A boolean is never empty: unchecked means `false`.
- **`regex`.** It is **anchored**: the whole value must match `^(?:regex)$`. Demo step 2 relies on this: "4471" fails `INV-\d+`.
- **`min` / `max`.** For text they bound the length; for number and money they bound the value.
- **Number and money parsing.** Numbers parse after normalizing "1 240,50" to "1240.50". Money amounts are decimal strings with at most 4 decimals.
- **Dates and options.** A `date` must be `YYYY-MM-DD`, and a single-select value must be one of `validation.enum`.

How 422 errors reach the screen:
- The UI maps each `errors[].path` to a field (`fieldKeyOfPath`). It understands `values.key`, `/values/key`, `values[key]` and `values.key.amount`, and a bare `key`.
- Errors it cannot map show in a banner.

## 4. Template changes (D-21), as the editor enforces and the mock checks

**Allowed:**
- add a field;
- relabel a field, or change its help text;
- reorder fields;
- change `required`, `regex`, `min` / `max` and `multiline`;
- add enum options;
- retire or restore a field;
- retire the template.

**Refused**, with 422 `TEMPLATE_CHANGE_NOT_ADDITIVE`:
- changing a saved field's `key`, `type` or `multi`;
- removing a saved enum option;
- leaving a saved field out of the PUT (retire it instead).

**Locked in the UI** (the server does not check this): changing a money field's `currency`.

**Tightening rules is allowed.** It applies to the next edit of each document; stored values are not revalidated. Integration should confirm this with CORE.

## 5. Rights in the UI

- **Metadata tab.**
  - Everyone with readMeta sees the template, the values, tags, links and history.
  - With `editMeta` the user also gets the template picker, Edit, the tag input and tag removal, and adding or removing links.
  - A checkout held by someone else does not block metadata edits (D-22, Q-05); the ETag still guards them.
- **Admin → Templates.**
  - The nav item and the routes need `admin.templates`; without it, `/admin/templates*` shows the 403 page.
  - Every signed-in user may `GET /templates` (for the picker).

## 6. Mock seed `dms.mock.sample=phase4`

- The Phase 3 seed, plus `scan-receipt.png` in `/HR`.
- Tags `q3`, `q4`, `paid`, `unpaid`, `urgent`, with usage counts.
- An active template "Contract" with 7 fields covering most types: `contractNo` (text, required, regex `C-\d+`), counterparty, startDate, value (money), kind (enum), owner (user) and notes (long text).
  - `Employee-handbook.pdf` uses it with values, so its fields are "in use".
- No "Invoice" template.

## 7. Demo verification

- **Mock run.** `apps/web/e2e/phase4.spec.ts` (mock build) runs demo steps 1–5. In step 3 the "other tab" writes through the API from the same page, because each mock tab keeps its own in-memory data.
- **Real stack.** `apps/web/e2e/demo/phase4.demo.ts` is the real-stack script for `pnpm demo:verify 4`:
  - it uses two tabs for step 3;
  - it creates "Invoice <run id>" when "Invoice" already exists;
  - it removes q4, paid and the receipt link first, so it can run again.
- **Not wired yet.** `tools/demo/verify.mjs` has no Phase 4 probe list. CORE's T4.90 should add one, for example cross-tenant and isolation, next to `demo:phase4`.
- **What the seed needs:**
  - alice can read ACME INV-4471 (Finance) and scan-receipt.png (HR);
  - admin has `admin.templates`;
  - the history actor's `displayName` is "Alice Martin".

## 8. Open points for integration

1. **Template update granularity.** The UI sends the whole definition in one `PUT /templates/{id}`. If CORE ships per-field endpoints (`POST /templates/{id}/fields`, `PATCH …/fields/{fieldId}`, a reorder call), `updateTemplate` becomes a sequence; the screen does not change.
2. **Tag creation rights.** Who may `POST /tags`? The UI offers "Create tag …" to anyone with editMeta on the document.
3. **Removing a template from a document** (`templateId: null`) is supported by the client and the mock, but the picker does not offer it yet.
4. **History contents.**
   - Does CORE's audit diff carry field labels?
   - Does it carry link and tag events in the same feed?
   - If not, the UI falls back to the key, and the step-5 checks on tags and links will need adjusting.
