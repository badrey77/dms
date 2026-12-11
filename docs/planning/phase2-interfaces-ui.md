# Phase 2 interfaces — UI stream (T2.40–T2.43)

Status: CURRENT for branch `phase2-ui`. This file lists every endpoint and shape that the web app codes against
in Phase 2, and every assumption the UI made. The client is hand-typed in `packages/api-client/src/phase2/`
(`types.ts`, `api.ts`), and the MSW mocks are in `packages/api-client/src/mocks/{identity,phase2}.ts`. At
integration, each wrapper is replaced by its generated (Orval) twin wherever the names match.

The shapes follow CORE's `docs/planning/phase2-interfaces.md` (branch `phase2-core`, commit `2e45d8a`). PIPE had
no published Phase 2 contract when this was written, so §5 consists of UI assumptions.

## 0. Conventions used by the UI

- ETag `W/"<rowVersion>"` and `If-Match` follow D-22. A 412 `VERSION_CONFLICT` opens a dialog: "…changed, reload?".
- **403 `ACCOUNT_DISABLED`**, on any call, sets a global flag. The protected layout then shows the full page
  "Your account is disabled" (Retry, Sign out). Code: `features/auth/accountState.ts`, `app/queryClient.ts`.
- **403 `PERMISSION_REQUIRED`** on an admin route shows the 403 page.
- The **13 rights** are sent as wire names, in bit order (`RIGHT_NAMES`). Presets exist in the UI only
  (`RIGHT_PRESETS`): viewer, reader, contributor, editor, owner.
- **Rights-driven actions** read `rights` on folders, children and documents:

  | Action | Required right |
  |---|---|
  | New folder, Upload | `create` on the folder |
  | Move to…, drag | `editMeta` on the item and `create` on the target |
  | Delete | `delete` |
  | Permissions… (edit) | `manageAcl`; otherwise the dialog is read-only |
  | Download | `download` |
  | Check out | `editContent` |

  A Reader therefore sees Download but not Check out.
- **Navigation:**
  - Admin → Users needs `admin.users`.
  - Admin → Roles needs `admin.roles`.
  - Both come from `GET /me` `permissions`.
  - My uploads (`/uploads`) and Trash (`/trash`) are shown to everyone.

## 1. `GET /me` (CORE §2.2)

`Me & { groups?: [{id,name}], roles?: [{id,key,name}], permissions?: string[] }` is read by `useAccess()`.
Missing fields count as "no permissions".

## 2. ACL and principals (CORE §2.1)

The UI uses these endpoints:
- `GET /{folders|documents}/{id}/acl` returns `ResourceAcl` plus an ETag.
- `PUT /{folders|documents}/{id}/acl` takes `If-Match`.
- `GET /{folders|documents}/{id}/effective-rights`.
- `GET /principals?q=&limit=20`.

`ResourceAcl` has these fields:

| Field | Shape |
|---|---|
| `resource` | `{type, id, name}` |
| `aclId` | |
| `aclName` | |
| `inherited` | |
| `inheritedFrom` | `{type, id, name} \| null` |
| `entries` | `[{principal, rights, preset}]` |
| `rights` | the caller's rights |
| `rowVersion` | |

What the dialog sends with Save:

| Situation | Body |
|---|---|
| Inheriting, unchanged | `{inherit: true}` |
| Break | `{inherit: false, entries}`: the copied inherited entries as edited, never the bare `{inherit:false}` |
| Restore | `{inherit: true}` |

Dialog behaviour:
- **Edit rights.** The dialog takes `manageAcl` from `ResourceAcl.rights` and falls back to `GET …/effective-rights`.
- **Restore inheritance.** It is offered for any document, and for any folder except the root. The UI decides by
  the presence of a parent, because CORE sends `inheritedFrom` only while the item inherits.
- **Effective access panel.** It calls `effective-rights?principalType=user&principalId=` for a user entry.
  Checking another principal needs `manageAcl`.
- **Principal labels.** The principal picker shows `displayName` with `secondary`, such as an email or a role key.
  An entry for `everyone` is labelled "All users".

Assumption **A-ACL-1**: `entries[].principal` has the same `Principal` shape as `/principals`, and `id` is
null for `everyone`.

## 3. Move, trash, restore (CORE §2.3)

The UI uses these endpoints:
- `POST /{folders|documents}/{id}/move {targetFolderId}`, with `If-Match` from the row's `rowVersion` when known.
- `DELETE /documents/{id}`, which returns 200 `Document`.
- `DELETE /folders/{id}`, which returns 204.
- `POST /documents/{id}/restore`.
- `GET /documents?status=trashed&trashedBy=me`. Each row carries `folderId, folderPath, trashedAt, trashedBy` and
  `rights`.

Each failure shows a specific message (`ops.move.*`, `ops.trash.*`, `trash.errors.*` in `locales/*.json`):

| Status and code | Meaning in the UI |
|---|---|
| 403 | You need edit on the item and add on the folder |
| 404 | Gone or invisible |
| 409 `DOCUMENT_LOCKED` | |
| 409 `LEGAL_HOLD_ACTIVE` | |
| 409 `NAME_CONFLICT` | |
| 409 `INVALID_MOVE` | |
| 409 `FOLDER_NOT_EMPTY` | |
| 409 `INVALID_TRANSITION` | |
| 409 `CONFLICT` | On restore: the original folder is in the trash |
| 412 | |

Any other code falls back to the problem `title`.

Optimistic updates:
- Rows leave the `/folders/{id}/children` caches at once and come back on failure. The source folder, the target
  folder and the items are invalidated afterwards.
- Restore removes the row from the Trash list optimistically.

Drag-and-drop:
- Grid rows carry the type `application/x-dms-items`, a JSON array of `{id, kind, name, rowVersion}`.
- The rows can be dropped onto folders of the folder tree.
- The "Move to…" dialog is the keyboard alternative (SC 2.5.7). It is a single-selection tree. Folders you cannot
  pick stay focusable and expandable (`disabledBehavior="selection"`).

Activity labels: `document.moved` ("Moved to {{path}}", from `details.to`), `document.trashed`,
`document.restored`, and `acl.changed`.

Assumption **A-MOVE-1**: the details of `document.moved` include `to`, the target path. If they do not, only the
label "Moved" is shown.

## 4. Identity admin (CORE §2.2)

| UI action | Endpoint |
|---|---|
| Users list and search | `GET /users?q=&status=` |
| Deactivate and reactivate | `PATCH /users/{id} {status: "disabled" \| "active"}` (deactivate has a confirm dialog) |
| Roles dialog, role members | `PUT /users/{id}/roles {roleIds}` (the complete set) |
| Roles list | `GET /roles` (Role `{id,key,name,description,permissions,system,userCount}`) |
| New role | `POST /roles {key,name,description,permissions}` (422 field errors on `key` and `name`; 409 `NAME_CONFLICT` shown on Key) |
| Edit custom role | `PATCH /roles/{id}` |
| Delete custom role | `DELETE /roles/{id}` |

Further details:
- System roles are read-only in the UI: there are no Edit or Delete buttons. CORE does allow renaming them, so the
  UI is simply stricter here.
- The permission checklist uses the static `PERMISSION_NAMES`, which matches the CORE catalogue including
  `admin.acls`, `ingest.read` and `ingest.admin`.

Assumption **A-ADM-1**: `GET /permissions` is not called yet. It could replace the static list, but labels come
from `locales/*.json` `permissionNames.*` either way.

The UI does not cover groups admin or named ACLs (`/groups`, `/acls`). They are not in the T2.42 scope.

## 5. Ingest operations (PIPE T2.20): UI assumptions

| Endpoint | Assumption |
|---|---|
| `GET /ingest?submittedBy=me&status=&cursor&limit` | Returns an `IngestJobPage` (Phase 1 `IngestJob`). `status` is one of the Phase 1 `ListIngestJobsStatus` values. |
| `POST /ingest/{id}/retry` | Returns 202 `IngestJob`, or 409 `NOT_RETRYABLE` (shown with the problem title). |
| `POST /ingest/{id}/cancel` | Returns 200 `IngestJob`, or 409 `INVALID_TRANSITION` once final. |

Display rules:
- Retry is shown for failed jobs and is enabled only when `job.retryable` is true. When that field is missing, the
  UI uses `errors.at(-1).retryable` (**A-ING-1**).
- Cancel is shown for queued, running or review jobs.
- The failure text is "Failed: " plus the message for the last error code. For `MALWARE` that gives
  "Failed: malware detected (quarantined)".
- The list polls while any job is not final.

## 6. Mock world (VITE_MOCK=1)

The mock world is seeded with `localStorage dms.mock.sample=phase2`.

Folders:
- The root is "All users: Viewer" and "admin role: Owner".
- Finance holds Invoices and Archive. Its ACL is the finance group as Owner, plus admin.
- HR holds Policies. Its ACL is the hr group as Owner, plus admin.

Documents:
- `Budget-2027.pdf` and `Q4-report.pdf` in Finance.
- `INV-4471.pdf` in Invoices.
- `Employee-handbook.pdf` in HR.

Users:
- acme: alice (finance, hr), bob (hr), admin, ivan, maria (finance), rita (records-manager), audrey (auditor).
- globex: gina (admin), gary.

Other behaviour:
- The signed-in user is `dms.mock.user.<slug>`. The mock login page at `/auth/login` lists every user.
- The world persists in `localStorage` (`dms.mock.world.<key>`; disable with `dms.mock.persist=0`). This lets
  sign-out and sign-in as another user keep the same data.
- Tenants other than acme get their own id range, so an acme id is "Not found" on globex.
