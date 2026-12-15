# Phase 4 interfaces (Metadata)

Status: **integrated on `phase-4`** (CORE T4.01–T4.05, T4.90; UI T4.40–T4.42; §12 web app, §13 integration notes). `packages/contracts/openapi.json` is the
contract for HTTP shapes; the Zod sources are `packages/contracts/src/metadata.ts`, `template-ref.ts` and
`events/metadata.ts`. The validation rules are pure TS in **`@dms/domain/metadata`** (`validateMetadata`,
`normalizeFieldValue`, `checkFieldDefinition`, `suggestKey`), so the web app's DynamicForm can run exactly the server's
checks client-side.

Sections: §1 model, §2 templates (T4.01), §3 document metadata (T4.02), §4 tags (T4.03), §5 links (T4.04),
§6 history (T4.05), §7 events, §8 audit actions, §9 errors, §10 demo data (T4.90), §11 known gaps, §12 web app
(T4.40–T4.42), §13 integration notes.

## 0. Coordination rules

- **Migrations.** CORE uses `0018`–`0029` (Phase 4: `0018_metadata.sql`). **PIPE keeps `0030`+.**
- One new error code: **`METADATA_INVALID` (422)** (§9). Every mutating route has `@Audited(...)`.
- CORE owns `contracts/src/metadata.ts`, `template-ref.ts`, `events/metadata.ts` and `domain/src/metadata.ts`.
- Names below (paths, operationIds, schema ids) are what the UI builds against; they only change with this doc.

## 1. Model (migration 0018)

| Table / column | What |
|---|---|
| `template (tenant_id, id, key, name, description, doc_type, status, classification_rules jsonb, extraction_hints jsonb, created_by, row_version, …)` | `key` unique per tenant and frozen; `name` unique per tenant (case-insensitive); `status ∈ draft, active, retired`. `classification_rules` and `extraction_hints` are **reserved for PIPE** (Phase 9), stored and returned opaque |
| `template_field (tenant_id, id, template_id, key, label, type, required, multi, validation jsonb, default_value jsonb, help, searchable, sort_order, retired, extraction_hints jsonb, …)` | unique `(template_id, key)`; `extraction_hints` reserved for PIPE |
| `document.template_id`, `document.metadata_version`, `metadata_updated_at`, `metadata_updated_by` | the document's template; the **metadata ETag** (`W/"<metadata_version>"`) is separate from the document's `row_version` |
| `field_value (tenant_id, id, document_id, field_id, ordinal, value_text, value_num numeric, value_date date, value_ts, value_bool, value_uuid, confidence, source)` | typed EAV (D-21). One row per value; multi fields one row per item (`ordinal`). money = `value_num` + currency in `value_text`; user = `value_uuid`. `source ∈ user, extraction, import, lookup`, `confidence` for PIPE. Per-type indexes `(tenant_id, field_id, value_*)` for Phase 5 range/equality search |
| `tag (tenant_id, id, name, color)` | name unique case-insensitive, ≤ 64 chars, no commas; `color` `#rrggbb` |
| `document_tag (tenant_id, id, document_id, tag_id, added_by, added_at)` | |
| `document_link (tenant_id, id, from_document_id, to_document_id, link_type, created_by, created_at)` | Repository context; unique `(from, to, type)`; no self links |

All tables are tenant-owned with forced RLS and composite FKs. The permission **`admin.templates`** (already in the
catalogue and the `admin` system role since 0013) guards every template mutation.

### 1.1 Field types

| `type` | Value on the wire | `validation` keys | `multi` |
|---|---|---|---|
| `text` | string (trimmed, ≤ 1000) | `regex` (whole value must match), `minLength`, `maxLength` | yes |
| `longtext` | string (≤ 20000) | `regex`, `minLength`, `maxLength` | no |
| `number` | number (also accepts a numeric string) | `min`, `max`, `decimals` | yes |
| `money` | `{amount: number, currency: "EUR"}` (input may be a bare number or `{amount}` when the field has a `currency`) | `min`, `max`, `decimals` (default 2), `currency` | no |
| `date` | `"YYYY-MM-DD"` | `min`, `max` (dates) | no |
| `datetime` | ISO 8601 with offset; returned as UTC `…Z` | `min`, `max` | no |
| `boolean` | `true` / `false` | — | no |
| `enum` | the option `value` (single select; with `multi: true` a multi select) | `options: [{value, label}]` (required, ≤ 500, unique values) | yes |
| `user` | user id (uuid); must be a user of the tenant | — | yes |
| `lookup` | string (Phase 16 resolves it through a connector; not checked in Phase 4) | `regex`, `minLength`, `maxLength`, `lookup: {connector, entity?}` | yes |

A `multi` value is an array (a scalar is accepted as a one-item array; duplicates are dropped; ≤ 100 items). Empty
string, `null` and `[]` mean "no value". Keys match `^[a-z][a-z0-9_]{0,62}$`; when absent they are derived from the
label (`Invoice no` → `invoice_no`). Reserved keys (built-in Phase 5 search fields): `id name tag tags folder template
type status text content author created modified updated version`. Regexes: ≤ 200 chars, must compile, no nested
quantifiers like `(a+)+`.

## 2. Templates (T4.01)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /templates?status=active\|draft\|retired\|all&q=&cursor&limit` | `listTemplates` | authenticated; a status other than `active` needs `admin.templates` (else 403 `PERMISSION_REQUIRED`) | 200 `TemplateListPage {items: TemplateSummary[], nextCursor}`, by name |
| `POST /templates` | `createTemplate` | `admin.templates` | 201 `Template` + `ETag`, `Location` |
| `GET /templates/{id}` | `getTemplate` | authenticated; a `draft` template is 404 without `admin.templates` | 200 `Template` + `ETag: W/"<rowVersion>"` |
| `PATCH /templates/{id}` | `updateTemplate` | `admin.templates`; `If-Match` **required** (428 / 412) | 200 `Template` + ETag |
| `DELETE /templates/{id}` | `deleteTemplate` | `admin.templates`; `If-Match` required; only when not `inUse` (else 409 `CONFLICT`: retire it) | 204 |
| `POST /templates/{id}/fields` | `addTemplateField` | `admin.templates`; `If-Match` (template ETag) required | 201 `Template` + ETag |
| `PATCH /templates/{id}/fields/{fieldId}` | `updateTemplateField` | `admin.templates`; `If-Match` (template ETag) required | 200 `Template` + ETag |
| `DELETE /templates/{id}/fields/{fieldId}` | `deleteTemplateField` | `admin.templates`; `If-Match` required; only when the field is not `inUse` (else 409: retire it) | 200 `Template` + ETag |

```ts
Template = {
  id, key, name, description: string|null, docType: string|null, status: 'draft'|'active'|'retired',
  fields: TemplateField[],            // by position; retired fields included (flagged)
  inUse: boolean,                     // a document uses it → cannot be deleted
  classificationRules: object|null, extractionHints: object|null,   // reserved for PIPE (Phase 9)
  createdAt, updatedAt, rowVersion,
}
TemplateField = {
  id, key, label, type, required, multi, validation: FieldValidation, defaultValue: FieldValue,
  help: string|null, searchable: boolean, position: number, retired: boolean,
  inUse: boolean,                     // some document has a value → key, type, multi frozen
  extractionHints: object|null,
}
FieldValidation = { regex?, minLength?, maxLength?, min?: number|string, max?: number|string, decimals?, options?: {value,label}[], currency?, lookup?: {connector, entity?} }
TemplateSummary = { id, key, name, description, docType, status, updatedAt, fieldCount }

CreateTemplate = { key?, name, description?, docType?, status?: 'draft'|'active' (default active),
                   fields?: CreateTemplateField[] (in display order, ≤ 200), classificationRules?, extractionHints? }
CreateTemplateField = { key?, label, type, required? = false, multi? = false, validation? = {}, defaultValue?,
                        help?, searchable? = true, position? (default last), extractionHints? }
UpdateTemplate = { name?, description?, docType?, status?, fieldOrder?: uuid[], classificationRules?, extractionHints? }
UpdateTemplateField = { key?, label?, type?, required?, multi?, validation?, defaultValue?, help?, searchable?,
                        retired?, position?, extractionHints? }
```

Rules (D-21, additive):
- `key` of a template never changes. A field's `key`, `type` and `multi` change only while it is **not `inUse`**
  (409 `CONFLICT` otherwise); a used field can only be **retired** (`retired: true`), and un-retired.
- Labels, help, `required`, `validation`, `defaultValue`, `searchable`, order: always editable. Existing values are not
  re-validated; the next save of a document checks them against the new rules.
- **Order**: `fieldOrder` in `PATCH /templates/{id}` (the ids listed come first in that order, the others keep their
  relative order after them), or `position` on one field (moves it there). This is what keyboard reorder saves.
- Status: `draft → active → retired → active`; a template in use cannot go back to `draft`. Only `active` templates can
  be assigned to documents. Non-admins see `active` and `retired` templates (`GET /templates/{id}`) but only `active`
  ones in the list.
- Every change bumps the template `rowVersion`; field routes take the **template** ETag and return the whole `Template`.
- 400 `VALIDATION_FAILED` with `errors[].path` such as `fields.2.validation.regex` or `validation.options` for bad
  definitions (§1.1); 409 `NAME_CONFLICT` for a duplicate template key/name or field key.

## 3. Document metadata (T4.02)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /documents/{id}/metadata` | `getDocumentMetadata` | READ_META | 200 `DocumentMetadata` + `ETag: W/"<metadataVersion>"` |
| `PUT /documents/{id}/metadata` | `updateDocumentMetadata` | EDIT_META; `If-Match` **required** (428 / 412); status allows metadata edits | 200 `DocumentMetadata` + ETag |
| `PUT /documents/{id}/template` | `changeDocumentTemplate` | EDIT_META; `If-Match` (metadata ETag) required | 200 `DocumentMetadata` + ETag |

```ts
DocumentMetadata = {
  documentId,
  template: TemplateRef|null,              // {id, key, name, status}
  values: Record<fieldKey, FieldValue>,     // every active field (null = no value) + retired fields that have a value
  tags: Tag[],                              // {id, name, color}
  users: UserSummary[],                     // the users referenced by `user` fields
  updatedAt: string|null, updatedBy: UserSummary|null,   // last metadata/template change
  metadataVersion: number,
}
FieldValue = string | number | boolean | {amount, currency} | FieldScalar[] | null
UpdateMetadata = { values: Record<fieldKey, unknown> }        // the WHOLE set: an absent active key = no value
ChangeTemplate = { templateId: uuid|null, mapping?: Record<oldKey, newKey|null>, values?: Record<newKey, unknown> }
```

- `PUT …/metadata` validates with `validateMetadata` (required, types, regex, ranges, options, users exist). Unknown
  keys and retired fields are errors. A document without a template accepts only `{values: {}}` (else 422
  `unknown_field`). Unchanged values do not bump `metadataVersion` (no audit row, no event).
- `PUT …/template`: values of the old template move to the new one through `mapping` (old key → new key, `null` = drop);
  a field without a mapping entry moves to the field with the **same key and type**. A moved value must be valid for
  the target field (else 422 on the target key). `values` then sets/overrides values of the new template. Fields still
  empty get their `defaultValue`. **`required` is not enforced here** (the user picks "Invoice", then fills it in);
  it is enforced on the next `PUT …/metadata`. Values that do not move are deleted (they stay in the history).
  `templateId` must be an `active` template (400 `VALIDATION_FAILED` otherwise); `null` removes the template.
  Same template id → only `values` are applied.
- The metadata ETag is **`metadataVersion`**, not the document `rowVersion`: renaming a document does not invalidate an
  open metadata form, and a metadata save does not invalidate the document ETag. `Document` (`GET /documents/{id}`)
  gains **`template: TemplateRef | null`**.
- Edit rules: EDIT_META after overlays; statuses `canEditMetadata` (not trashed, retained, disposed…) else 409
  `INVALID_TRANSITION`. A checkout by someone else does **not** block metadata edits (backend-core §3: guarded by the
  ETag only).
- Conflict (demo step 3): the second save with a stale ETag gets **412 `VERSION_CONFLICT`** with
  `currentRowVersion` = the current `metadataVersion`; the UI offers reload or compare (`GET …/metadata`).

## 4. Tags (T4.03)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /tags?q=&limit=1..50 (20)` | `listTags` | authenticated | 200 `TagList {items: Tag[]}`: names starting with `q` first, then names containing it, each by name |
| `POST /tags` | `createTag` | authenticated | 201 `Tag`; an existing name (case-insensitive) → **200** with the existing tag |
| `PUT /documents/{id}/tags` | `setDocumentTags` | EDIT_META; status allows metadata edits | 200 `DocumentTags {tags: Tag[]}` |

`SetDocumentTags = {tags: string[]}` (names, ≤ 50, each 1–64 chars, no commas): the whole set; unknown names are
created (the existing spelling wins for a case-insensitive match). Tags are a tenant-wide vocabulary; the autocomplete
lists names only (no usage counts, which could reveal documents the caller cannot read). Tags do **not** bump the
metadata ETag and take no `If-Match` (last writer wins on the tag set).

## 5. Links (T4.04)

| Method + path | operationId | Needs | Success |
|---|---|---|---|
| `GET /documents/{id}/links` | `listDocumentLinks` | READ_META on `{id}` | 200 `DocumentLinks {items: DocumentLink[]}` (≤ 500, newest first) |
| `POST /documents/{id}/links` | `createDocumentLink` | EDIT_META on `{id}`, READ_META on the target | 201 `DocumentLink` |
| `DELETE /documents/{id}/links/{linkId}` | `deleteDocumentLink` | EDIT_META on `{id}`; the link must touch `{id}` and its other end must be readable | 204 |

```ts
LinkType = 'related' | 'reference' | 'supersedes' | 'attachment_of' | 'reply_to' | 'email_parent'
DocumentLink = { id, type, direction: 'outgoing'|'incoming', document: LinkedDocument, createdBy: UserSummary, createdAt }
LinkedDocument = { id, name, status, mime: string|null, folderId, rights: Right[] }
CreateDocumentLink = { targetId: uuid, type: LinkType }
```

- `outgoing`: `{id}` → `document` ("this document supersedes / is an attachment of / replies to …"); `incoming`: the
  other way round. `related` is symmetric (stored once; A→B related and B→A related are the same link).
- **Visibility**: a link is listed only when the caller has READ_META on **both** ends. Links to documents the caller
  cannot read (or that are trashed or in capture for them) are **left out**, never 403. A target the caller cannot read
  is **404** on `POST`; so is a `linkId` whose other end is hidden on `DELETE`.
- 400 `VALIDATION_FAILED` for a self link; 409 `CONFLICT` for a duplicate (same ends and type; `related` either way).
- `GET /documents?q=<name contains>` (new filter on the existing list) lets the link picker find documents by name.

## 6. History (T4.05)

`GET /documents/{id}/metadata/history?cursor&limit` (`getDocumentMetadataHistory`, READ_META) → 200
`MetadataHistoryPage {items: MetadataHistoryEntry[], nextCursor, users: UserSummary[]}`, newest first. Built from the
audit rows `document.metadata_updated`, `document.template_changed`, `document.tags_changed`,
`document.link_added` and `document.link_removed` of the document:

```ts
MetadataHistoryEntry = { id /* audit id */, occurredAt, action, actor: UserSummary|null, changes: MetadataChange[] }
MetadataChange = { field: string /* field key, or 'template' / 'tags' / 'links' */, label: string,
                  type: TemplateFieldType|null /* null for 'template' and 'tags' */, before: unknown, after: unknown }
```

`before` / `after` are normalized values (§1.1; `null` = no value). Template changes have a `template` change
(before/after = template names) followed by the values that were moved or dropped. Tag changes have one `tags`
change (before/after = arrays of names). Link changes have one `links` change, `"<type>: <name>"` as `after` (added)
or `before` (removed), with the other document's **current** name; they are listed only when the caller can read the
other end (the rule of §5), so a page may hold fewer than `limit` entries. A link shows in the history of the document
it was added or removed on. `users` resolves the ids of `user` field values in the page.

## 7. Events (`packages/contracts/src/events/metadata.ts`, all v1, aggregate `document`)

| Type | Payload | Consumers (Phase 5+) |
|---|---|---|
| `document.metadata_updated` | `{documentId, templateId, changedFields: string[] /* keys */, metadataVersion}` | search indexer (re-project `fields`), records (`field_date` trigger), workflow rules |
| `document.template_changed` | `{documentId, fromTemplateId, toTemplateId, metadataVersion}` | search indexer |
| `document.tags_changed` | `{documentId, added: string[], removed: string[]}` (names) | search indexer (tags facet) |
| `document.link_added`, `document.link_removed` | `{linkId, fromDocumentId, toDocumentId, type}` (aggregate = from) | search (optional) |

Template changes emit no event (the search side reads labels/`searchable` live; a `template.*` event can be added when
a consumer needs it).

## 8. Audit actions (new)

`template.created`, `template.updated`, `template.deleted`, `template.field_added`, `template.field_updated`,
`template.field_deleted` (resource `template`, details = the changed properties); `tag.created`;
`document.metadata_updated` (details `{templateId, fields: [labels], changes: [{field, label, before, after}]}`),
`document.template_changed` (details `{template: {from, to}, changes}`), `document.tags_changed`
(details `{added, removed, changes}`), `document.link_added` / `document.link_removed` (details `{linkId, type, from,
to}`). The Activity tab (`GET /documents/{id}/activity`) shows `fields` and `template` (not the values); the history
(§6) and `GET /audit` show the values.

## 9. Errors

`422 METADATA_INVALID` (new): `Problem.errors[]` = `{path: "values.<key>", field: "<key>", code, message}` with
`code ∈ required, type, pattern, min, max, min_length, max_length, option, decimals, currency, too_many,
unknown_field, retired, unknown_user`. `message` is English and names the field label (e.g. "Invoice no must match
INV-\d+"). `Problem.errors[].field` is a new optional property.

Others: 400 `VALIDATION_FAILED` (request shape, bad field definition, inactive template, self link), 403
`PERMISSION_REQUIRED` (`admin.templates`), 403 `ACL_DENIED`, 404 `NOT_FOUND`, 409 `CONFLICT` / `NAME_CONFLICT` /
`INVALID_TRANSITION`, 412 `VERSION_CONFLICT`, 428 `PRECONDITION_REQUIRED`.

## 10. Demo data (`pnpm demo:phase4`, T4.90)

Builds on `pnpm demo:phase3` (same reset and seed), then as alice: checks that `ACME INV-4471` (Finance/Invoices 2026)
and `scan-receipt.png` (HR/Contracts) are readable by alice, and creates the tags **`q3`, `paid`, `vendor-acme`**
(tagging "Annual report" with `q3`) so the autocomplete has suggestions. The **Invoice template is not created**: the
admin builds it in step 1. `pnpm demo:verify 4` runs the cross-tenant probe, the isolation suite,
`tools/demo/phase4-probe.mjs` and `apps/web/e2e/demo/phase4.demo.ts` when present. Script: `docs/demo/phase-4.md`.

## 11. Known gaps

- `lookup` fields are stored as text; the connector lookup arrives in Phase 16. `extractionHints` /
  `classificationRules` are stored but unused until Phase 9.
- Tightening a field's validation does not re-validate existing values; they are checked on the next save.
- Tag names are tenant-wide: a user sees tag names used on documents they cannot read (names only, no counts).
- No `default_template_id` on folders yet and no template on `POST /ingest` (Phase 8/9).

## 12. Web app (T4.40–T4.42)

The UI stream built against assumed endpoints (its former `phase4-interfaces-ui.md`); integration moved it onto the
contract above. What the web app uses now:

### 12.1 Client (`packages/api-client/src/phase4/`)

The wire types are the generated ones (`Template`, `TemplateField`, `DocumentMetadata`, `Tag`, `DocumentLink`,
`MetadataHistoryPage`, …). The forms work on a **view model** (`phase4/types.ts`), which is what `@dms/ui` DynamicForm
takes, with converters both ways:

| View (form) | Wire (CORE) |
|---|---|
| `FormField.type: 'text'` + `multiline: true` | `type: 'longtext'` |
| `validation.enum: string[]` | `validation.options: [{value, label}]` (label = value when the editor saves) |
| text `validation.min` / `max` (length) | `minLength` / `maxLength` |
| `description`, `sortOrder` | `help`, `position` |
| money `{amount: "1240.00", currency}` (decimal string while typing) | `{amount: 1240, currency}` |
| user `{id, displayName}` | the user id, with `users[]` beside the values |

Wrappers (`phase4/api.ts`): `listTemplateSummaries({includeRetired})` (`status=active|all`), `loadTemplate`,
`createFormTemplate`, **`saveTemplate(original, etag, definition)`** (the editor's whole definition becomes `PATCH
/templates/{id}` for name / description / status, `POST …/fields` for new fields, `PATCH …/fields/{id}` for changed or
retired ones, `DELETE …/fields/{id}` for saved fields left out of the definition (the editor never does: it retires them), then `PATCH {fieldOrder}` when the order changed;
each call takes the template ETag of the previous answer; field errors are re-pathed to `fields.<index>.…`),
`loadMetadata` (`GET …/metadata` plus `GET /templates/{id}` for the fields), `putDocumentMetadata`,
`switchDocumentTemplate` (the dialog's new → old choice sent as CORE's old → new mapping, every other old key `null` =
dropped), `getMetadataHistory` (values converted with each change's `type`), `searchTags`, `putDocumentTags(names)`,
`searchDocumentsByName` (`GET /documents?q=`, items with `folderPath`). Links use the generated
`listDocumentLinks` / `createDocumentLink` / `deleteDocumentLink`. Keys follow CORE: `keyFromLabel` = `suggestKey`
(`Invoice no` → `invoice_no`), `isValidKey` = `KEY_RE`.

### 12.2 Screens

- **DynamicForm** (`packages/ui`, T4.40): every D-21 type, client validation mirroring `@dms/domain/metadata` (anchored
  regex, ranges, options, dates), 422 errors per field (mapped by `errors[].field`, else `path`), an error summary.
- **Metadata tab** (viewer, T4.41): template picker (with the field-mapping dialog when a template is already set),
  read view, Edit → Save / Cancel with the metadata ETag read when editing started; **412** opens the conflict dialog
  (reload, or compare theirs / mine, then keep theirs or save mine with their ETag); tags (autocomplete on
  `GET /tags?q=`, "Create tag …" for a new name, chips with remove; the set is saved by name without If-Match and patched
  into the cached metadata); links (both directions, add with a name search and a type, remove); **History** (action,
  who, when, each change before → after; template / tags / links rows labelled in the UI language). Edit controls need
  `editMeta`; a checkout by someone else does not block metadata edits.
- **Admin → Templates** (A3, T4.42, needs `admin.templates`; the nav item and `/admin/templates*` are hidden / 403
  otherwise): list (name, key, fields, status, updated), editor with field dialog (label, key derived from it, type,
  required, long text, multi for enum / user, pattern, min / max, currency, options), keyboard reorder (↑/↓ on the handle,
  Alt+↑/↓ anywhere in the row, announced) and drag, Preview (the DynamicForm of the draft), retire / restore fields,
  retire the template. Saved fields lock key, type (long text included), multi and currency, and saved options cannot be
  removed (stricter than CORE, which allows these changes until a value exists).

### 12.3 Mocks and e2e

- MSW (`mocks/phase4.ts`, seed `dms.mock.sample=phase4`) speaks the contract above: per-field template routes with 409
  once a field is in use, metadata ETag = `metadataVersion`, 422 `METADATA_INVALID` from the same validator
  (`@dms/domain/metadata`), history with CORE's actions, tags by name. Seed: the Phase 3 seed plus `scan-receipt.png`
  in `/HR`, tags `q3 q4 paid unpaid urgent`, an active "Contract" template (7 fields, every common type) used by
  `Employee-handbook.pdf`; no "Invoice".
- `apps/web/e2e/phase4.spec.ts` (mock build): demo steps 1–5 with axe on every new screen and dialog.
- `apps/web/e2e/demo/phase4.demo.ts` (real stack, `pnpm demo:verify 4`): two tabs for step 3; re-runnable (creates
  "Invoice <run id>" when "Invoice" exists, removes q4 / paid / the receipt link first).

## 13. Integration notes (`phase-4`)

- **Merge.** CORE then UI, no textual conflicts. Generated files regenerated (`pnpm db:types`, `pnpm openapi:gen`,
  `api:gen`), not hand-merged. The UI's hand-typed client collided with the generated model (`Template`,
  `DocumentMetadata`, `Tag`, `createTemplate`, …); it became the adapter of §12.1 over the generated types.
- **UI assumptions corrected** (UI → CORE): whole-definition `PUT /templates/{id}` with 422
  `TEMPLATE_CHANGE_NOT_ADDITIVE` → `PATCH` + per-field operations, 409 for key / type / multi changes once in use;
  metadata ETag = document row version → `metadataVersion`; 422 `VALIDATION_FAILED` → `METADATA_INVALID` with
  `field`; camelCase keys → snake_case (`KEY_RE`, `suggestKey`); `PUT …/tags {tagIds}` with If-Match returning the
  metadata → `{tags: names}`, no If-Match, returns `{tags}`; template mapping new → old → old → new (unmapped old keys
  sent as `null`); `includeRetired` → `status=all`; history `at` / `metadata.updated` / `$tags` → `occurredAt` /
  `document.metadata_updated` / `tags`; money amounts strings → numbers, user values objects → ids + `users[]`;
  `GET /documents?q=` returns `DocumentListItem`s (with `folderPath`); `Tag.usageCount` and `Template.documentCount`
  do not exist (the admin list dropped its Documents column); `lookup` has no option list.
- **CORE additions during integration.** The history includes link added / removed (§6), so demo step 5 shows links.
- **First run of the Phase 4 integration tests** (they had never run): 2 of 20 failed, both real bugs, fixed in
  CORE: the Activity tab dropped `fields` / `template` of metadata rows (§8), and `document.tags_changed` listed names in
  lookup order (now sorted). Review found one leak, also fixed: Activity showed the **name of the other end** of a link
  (audit `details.name`) to every READ_META holder; link rows now show only the link type.
