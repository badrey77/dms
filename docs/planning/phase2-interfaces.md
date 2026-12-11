# Phase 2 interfaces (CORE, PIPE and UI)

Status: CURRENT after the Phase 2 integration (branch `phase-2`). §0–§10 are CORE (T2.01–T2.09, T2.90), §11 is
PIPE (T2.20 and its side of T2.09), §12 is the web app (T2.40–T2.43).
`packages/contracts/openapi.json` stays the contract for HTTP shapes; the Zod sources are in
`packages/contracts/src/{acl,principals,admin,audit,file-operations,iam}.ts` and `ingest/ingest.ts`.

## 0. Coordination rules

- **Migrations.** CORE uses `0013`–`0019` (0013–0015 used). **PIPE uses `0020`+.**
- New error codes: `ACCOUNT_DISABLED` (403), `PERMISSION_REQUIRED` (403), `FOLDER_NOT_EMPTY` (409),
  `INVALID_MOVE` (409). Existing ones keep their meaning (`ACL_DENIED` 403, `NOT_FOUND` 404 without READ_META).
- Every mutating route still needs `@Audited(...)` (reflection test).

## 1. Model changes (T2.01)

- Tenant-owned tables (forced RLS, composite FKs): `group` (`source` local | idp | scim, `external_id` = claim
  value for idp groups), `group_member`, `role` (`key`, `permissions text[]`, `system`), `user_role`,
  `break_glass_grant`, `audit_seal`. `acl` gains `row_version` (ACL ETag). `user` gains `deactivated_at/by`,
  `row_version`. `document` gains `trashed_at/by`; `folder` gains `deleted_by`.
- **System roles** (`@dms/domain/iam` `SYSTEM_ROLES`, seeded by SQL `app_seed_tenant_iam()`):

  | key | permissions |
  |---|---|
  | `admin` | admin.users, admin.roles, admin.acls, admin.templates, admin.volumes, admin.pipeline, admin.workflows, capture.review, audit.read, acl.break_glass, ingest.read, ingest.admin |
  | `indexer` | capture.review |
  | `records-manager` | records.manage, records.legal_hold, records.dispose_approve |
  | `auditor` | audit.read, audit.export, ingest.read |

  Permission catalogue: `GET /permissions` / `PERMISSIONS` in `@dms/domain/iam`. Roles never bypass ACLs.
- **Root ACL** of every tenant (new and upgraded by migration 0013): `everyone` (all authenticated users of the
  tenant) **Viewer** (readMeta, readContent), role `admin` **Owner**. The root never inherits.
  New tenants: `app_seed_tenant_root(name)` (provisioning and `@dms/testing` `createTestTenant`).
- **Bootstrap admin.** At JIT provisioning (login or first bearer call), the user whose email equals the tenant's
  `--admin-email` (`tenant.settings.adminEmail`) gets the `admin` role (see §4).
- **Presets** (UI only; masks are stored): viewer = readMeta+readContent; reader = viewer+download;
  contributor = reader+annotate+editMeta+editContent+create+startWorkflow; editor = contributor+delete+redact;
  owner = all 13 bits.

## 2. HTTP endpoints (under `/api/v1`)

### 2.1 ACL and principals (T2.04)

| Method + path | Needs | Success | Notes |
|---|---|---|---|
| `GET /folders/{id}/acl`, `GET /documents/{id}/acl` | READ_META | 200 `ResourceAcl` + `ETag: W/"<rowVersion>"` | `{resource{type,id,name}, aclId, aclName, inherited, inheritedFrom{type,id,name}\|null, entries[{principal, rights[], preset}], rights (caller), rowVersion}` |
| `PUT /folders/{id}/acl`, `PUT /documents/{id}/acl` | MANAGE_ACL, If-Match | 200 `ResourceAcl` + ETag | Body `UpdateResourceAcl {inherit, entries?, aclId?}`: `{inherit:true}` restore; `{inherit:false}` break (copy parent entries); `{inherit:false, entries}` own ACL = exactly these entries; `{inherit:false, aclId}` named ACL. 400 `VALIDATION_FAILED` when no entry keeps `manageAcl` (lock-out guard) or a principal does not exist; restoring inheritance on the root → 409 `CONFLICT` |
| `GET /folders/{id}/effective-rights`, `GET /documents/{id}/effective-rights` | READ_META (own); MANAGE_ACL for another principal | 200 `EffectiveRights {principal, rights, aclRights}` | `?principalType=user\|group\|role\|everyone&principalId=` |
| `GET /principals?q=&types=user,group,role,everyone&limit=20` | authenticated | 200 `{items: Principal[]}` | `Principal {type, id\|null, displayName, secondary (email / role key / group source), status}`; `everyone` is listed as "All users" when it matches `q` (or `q` empty) |
| `GET /acls` | authenticated | 200 `{items: NamedAcl[]}` | named (shared) ACLs: `{id, name, entries, usage{folders,documents}, rowVersion, updatedAt}` |
| `POST /acls` | `admin.acls` | 201 `NamedAcl` | `{name, entries}`; 409 `NAME_CONFLICT` |
| `GET /acls/{id}` | authenticated | 200 `NamedAcl` | |
| `PATCH /acls/{id}` | `admin.acls`, If-Match | 200 `NamedAcl` | `{name?, entries?}`; emits `acl.changed` |

ACL entry input: `{principalType, principalId (null for everyone), rights: Right[] (≥1)}`.

### 2.2 Identity admin (T2.05)

| Method + path | Needs | Success | Notes |
|---|---|---|---|
| `GET /users?q=&status=&roleId=&groupId=&cursor&limit` | `admin.users` | 200 `AdminUserPage` | `AdminUser {id, displayName, email, status, lastLoginAt, createdAt, deactivatedAt, groups[GroupRef], roles[RoleRef], permissions[], rowVersion}`; by name |
| `GET /users/{id}` | `admin.users` | 200 `AdminUser` + ETag | |
| `PATCH /users/{id}` | `admin.users` (If-Match optional) | 200 `AdminUser` | `{status: active\|disabled}`; 409 `CONFLICT` for yourself. A disabled user gets **403 `ACCOUNT_DISABLED`** on every API call (session kept, so reactivation works without a new login) |
| `PUT /users/{id}/roles` | `admin.users` | 200 `AdminUser` | `{roleIds}` = the complete set; 409 when removing the last admin |
| `GET /groups?q=&cursor&limit` | `admin.users` | 200 `GroupPage` | `Group {id, name, description, source, externalId, memberCount, createdAt, rowVersion}` |
| `POST /groups` | `admin.users` | 201 `Group` | local group `{name, description?}`; 409 `NAME_CONFLICT` |
| `GET /groups/{id}` | `admin.users` | 200 `GroupDetail` (+ `members[]`) | |
| `PATCH /groups/{id}` | `admin.users` | 200 `Group` | local only (idp → 409 `CONFLICT`) |
| `DELETE /groups/{id}` | `admin.users` | 204 | local only; its ACL entries are removed |
| `PUT /groups/{id}/members` | `admin.users` | 200 `GroupDetail` | `{userIds}` complete list; local only |
| `GET /roles` | `admin.users` or `admin.roles` | 200 `{items: Role[]}` | `Role {id, key, name, description, permissions, system, userCount, rowVersion}` |
| `POST /roles` | `admin.roles` | 201 `Role` | `{key, name, description?, permissions}`; unknown permission → 422 |
| `GET /roles/{id}` | `admin.users` or `admin.roles` | 200 `Role` | |
| `PATCH /roles/{id}` | `admin.roles` | 200 `Role` | system roles: name/description only (permissions → 409) |
| `DELETE /roles/{id}` | `admin.roles` | 204 | system roles → 409; its ACL entries and assignments are removed |
| `GET /permissions` | authenticated | 200 `{items: [{key, description}]}` | |

Missing permission → **403 `PERMISSION_REQUIRED`** (`detail` names it). `GET /me` now also returns
`groups[{id,name}]`, `roles[{id,key,name}]` and `permissions[]`.

### 2.3 Move, trash, restore (T2.06)

| Method + path | Needs | Success | Errors |
|---|---|---|---|
| `POST /folders/{id}/move {targetFolderId}` | EDIT_META on it, CREATE on target, If-Match | 200 `Folder` + ETag | 409 `INVALID_MOVE` (root, into itself or a descendant), 409 `NAME_CONFLICT` |
| `POST /documents/{id}/move {targetFolderId}` | EDIT_META on it, CREATE on target, If-Match | 200 `Document` + ETag | 409 `INVALID_TRANSITION` in capture or the trash |
| `DELETE /documents/{id}` | DELETE, If-Match | 200 `Document` (status `trashed`) | 409 `LEGAL_HOLD_ACTIVE`, `DOCUMENT_LOCKED` (other holder), `INVALID_TRANSITION` |
| `POST /documents/{id}/restore` | DELETE | 200 `Document` | 409 `CONFLICT` when its folder is in the trash |
| `DELETE /folders/{id}` | DELETE, If-Match | 204 | 409 `FOLDER_NOT_EMPTY` (live subfolders or non-trashed documents), root → 409 `CONFLICT` |
| `POST /folders/{id}/restore` | DELETE | 200 `Folder` | 409 `NAME_CONFLICT`, `CONFLICT` (parent in the trash) |
| `GET /documents?status=&trashedBy=me&checkedOutBy=me&folderId=&cursor&limit` | READ_META (rows filtered) | 200 `DocumentListPage` | items = `FolderChild` document rows + `folderId, folderPath, trashedAt, trashedBy`; trashed rows newest first, others by name |
| `POST /documents/{id}/break-glass {reason, minutes=30}` | permission `acl.break_glass` | 200 `BreakGlassGrant` | read access (readMeta, readContent, download) for that user and document until `expiresAt`; audited `document.break_glass` with `severity: high` |

Inherited ACLs follow moves: an inheriting folder or document moved under another parent points at the new
parent's ACL, and so do its inheriting descendants (`acl.reassigned reason=move`). Moves are synchronous
(10k-node subtree < 2 s); the > 10k async operation is not implemented yet (see §8).

### 2.4 Audit (T2.07)

| Method + path | Needs | Success |
|---|---|---|
| `GET /audit?actorId=&action=&resourceType=&resourceId=&documentId=&outcome=&from=&to=&cursor&limit` | `audit.read` | 200 `AuditPage`, newest first. `action` ending in `.` is a prefix. Items carry `sealSeq` (null until sealed). The query is audited `audit.queried` |
| `GET /audit/verify` | `audit.read` | 200 `AuditVerify {ok, sealed, unsealed, headSeq, headHash, mismatch{seq,auditId,reason}\|null}` |

Activity (`GET /documents/{id}/activity`) now also shows `document.moved` (details `{name, from, to, toName}`:
folder ids and the target folder's name), `document.trashed`, `document.restored`, `acl.changed` (document ACL
edits). `folder.moved` audits carry the same `toName`.

## 3. Authorization v1 (T2.03) — ports for PIPE

- **Principal** (`@dms/auth` `Principal`) now carries `groupIds`, `roleIds` and `permissions` (session and
  bearer alike), loaded by `PrincipalDirectory` (`core/iam`), cached 60 s per `tenant:<id>:user:<id>` and
  invalidated through `NOTIFY acl_cache` (payload `{"tenantId","userId"|null}`) on membership, role, status and
  ACL changes. `readableAclIds` is cached 60 s per tenant and principal set, flushed per tenant on `acl_cache`.
- **`AuthorizationService.hasPermission(principal, permission)`** (sync, from the principal) and
  **`requirePermission(permission)`** (throws 403 `PERMISSION_REQUIRED`, denial audited).
- **`PipeAccessPort.hasPermission(principal, permission)`** — required, implemented by `CorePipeAccessAdapter`
  over `AuthorizationService.hasPermission`. PIPE checks `ingest.read` (see other users' jobs: admin, auditor) and
  `ingest.admin` (retry/cancel other users' jobs: admin); `admin.pipeline` implies both (§11.2).
- `DocumentAccessService.load/loadIn` and `FolderAccess.load` keep their signatures; the overlays now see
  `seesCapture` = permission `capture.review` (in-capture documents visible to reviewers, still subject to the ACL),
  and the break-glass grant.
- `FolderAccess.load(trx, id, required, {includeDeleted})` — new option (restore).

## 4. Group sync from claims (T2.02) and bootstrap admin

- The `groups` claim (Keycloak `oidc-group-membership-mapper`, `full.path=false`, so `finance`, `hr`) is
  applied at BFF login, at session refresh and at a bearer user's (re)load: each claim value becomes an `idp`
  group (`external_id` = value, created on first sight) and the user's idp-group memberships are set to exactly
  the claim. Local groups are never touched. Changes emit `membership.changed` and are audited
  `user.groups_synced`.
- Bootstrap admin: when a user is provisioned whose email equals `tenant.settings.adminEmail` (`--admin-email`)
  and no active user holds `admin`, the user gets `admin` (audited `user.roles_changed`, actor system).

## 5. Events (`packages/contracts/src/events/{iam,repository}.ts`, version 1)

`acl.changed {aclId,rowVersion}`, `acl.reassigned {resourceType,resourceId,fromAclId,toAclId,reason,folders,documents}`,
`membership.changed {userId,source,added/removedGroupIds,added/removedRoleIds}`, `user.status_changed {userId,status}`,
`folder.moved {folderId,fromParentId,toParentId,subtreeFolders,rowVersion}`, `folder.trashed`, `folder.restored`,
`document.moved {documentId,fromFolderId,toFolderId,rowVersion}`; `document.trashed` / `document.restored` are the
lifecycle events.

## 6. Audit actions (new)

`acl.changed`, `acl.named_created`, `acl.named_updated`, `folder.moved`, `folder.trashed`, `folder.restored`,
`document.moved`, `document.trashed` (lifecycle), `document.restored` (lifecycle), `document.break_glass`,
`user.status_changed`, `user.roles_changed`, `user.groups_synced`, `group.created`, `group.updated`,
`group.deleted`, `group.members_changed`, `role.created`, `role.updated`, `role.deleted`, `audit.queried`,
`permission.denied`.

## 7. Audit sealer, verify, tamper demo (T2.07)

- `audit_seal (tenant_id, id, seq, audit_id, audit_occurred_at, prev_hash, hash)`, insert-only.
  `hash = sha256_hex(prev_hash || '|' || audit_event_canonical(row))`, genesis prev = 64 zeros; the canonical text
  is computed in SQL (`audit_event_canonical`), the hash in Node (`AuditSealService`, `chainHash`).
- **Deviation from the plan:** the sealer runs as `dms_worker` inside the tenant's RLS transaction (not as
  `dms_relay` across tenants): one chain per tenant, no cross-tenant role needed. Concurrent sealers are serialized
  by a per-tenant advisory lock; candidates are events not yet sealed and newer than the head minus 10 min
  (commit lag), in `(occurred_at, id)` order.
- Worker queue `audit.seal` (tenant, singleton per tenant), fanned out every minute by the platform cron
  `cron.audit-seal` and every 5 s by an in-process ticker (`AuditJobs`, apps/worker).
  `audit.anchor` (nightly 02:30, `cron.audit-anchor`) seals, then writes `{tenantId, date, headSeq, headHash}` to
  `dms-audit-archive` under `tenants/<id>/audit-anchors/<yyyy-mm-dd>.json` (`S3_BUCKET_AUDIT_ARCHIVE`) and audits
  `audit.anchored`.
- `pnpm audit:verify [<slug>...]` (runs `dist/cli/audit-verify.js` in the api container; `--no-seal` skips the
  initial seal) prints `OK`/`BROKEN` per tenant with the first broken link; exit 1 when broken.
  `pnpm demo:tamper-audit [<slug>]` (dev stack only) edits one sealed row as the Postgres superuser with triggers
  disabled (`session_replication_role = replica`).

## 8. Seeded demo data (`pnpm demo:phase2`, T2.90)

| Tenant | Users (password `demo`) | Groups | Roles |
|---|---|---|---|
| acme | admin, alice, bob, ivan, maria, rita, audrey (local accounts) | finance (alice, maria), hr (alice, bob) — Keycloak groups, synced from the claim | admin: `admin` (bootstrap); auditor: `audrey`; ivan: none |
| globex | gina, gary (through "Globex SSO") | finance (gina), hr (gina, gary): local groups created by gina | admin: `gina` (bootstrap) |

Folders (both tenants): `Finance` (own ACL: group finance Owner, role admin Owner) with `Invoices 2026`;
`HR` (own ACL: group hr Owner, role admin Owner) with `Contracts`. Documents ingested through the API:
`invoice-acme.pdf`, `invoice-acme-v2.pdf` in Finance/Invoices 2026, `scan-receipt.png` in HR/Contracts. The same
`invoice-acme.pdf` is ingested in both tenants (per-tenant dedup check: two blobs).

## 9. Isolation suite (T2.09)

`pnpm test:isolation` (`tools/isolation/run.mjs`, against the demo stack after `pnpm demo:phase2`):
enumerates every operation in `openapi.json`, calls each with acme ids (globex credentials on the globex host,
and acme credentials on the globex host), and runs the check modules listed in `tools/isolation/checks/index.mjs`.
**Extension point:** add a module exporting `{ name, run(ctx) }` and append it to `CHECKS`; `ctx` gives
`acme`/`globex` sessions, seeded ids, `psql(role, ...sql)`, `check(name, ok, detail)`. PIPE's module
(`pipe.mjs`, §11.5) is bound by `checks/pipe-harness.mjs`, which builds PIPE's `ctx` (`sql` as `dms_api` with
`app.tenant_id`, `listJobs` from `pgboss.job`, `tenants` with the session headers) and ingests its probe PDF into a
throw-away `_isolation-<run>` folder per tenant that it trashes afterwards.

## 10. Known gaps

- **Moves are synchronous.** A 10k-folder subtree moves in well under 2 s (int test); the async path for larger
  subtrees (job + progress) is not built.
- **Group sync for brokered IdPs:** groups come from the tenant realm's `groups` claim. Globex users brokered from
  `ext-globex` do not carry their corporate groups into the tenant realm (no IdP mapper yet), so globex uses local
  groups. SCIM (`source = 'scim'`) is schema-only.
- **Bearer principals** cache the user row 60 s: a changed `groups` claim on bearer tokens is synced at most once a
  minute (cookie sessions sync at login and at every token refresh).
- **Deactivation** is enforced on every API call (403 `ACCOUNT_DISABLED`); it does not disable the Keycloak
  account or revoke tokens at the IdP.
- **Break-glass** grants read rights (`readMeta`, `readContent`, `download`) on one document for 5–240 minutes;
  there is no UI to list or revoke active grants, and no notification to the document's owners yet.
- **Effective rights** of a group or role principal ignore the user-specific overlays (lock, capture visibility).
- **Audit anchors** are written to a bucket created with Object Lock, but no retention is set on the objects yet.
- **Isolation suite** covers the API operations of `openapi.json` and the database; WebSocket/SSE channels do not
  exist yet. Some operations reject the probe's body before looking the id up (reported as `WARN`, not a leak).

## 11. PIPE: ingest operations (T2.20) and PIPE isolation checks (T2.09)

Zod source of truth: `packages/contracts/src/ingest/ingest.ts`.

### 11.1 HTTP endpoints (under `/api/v1`, errors are `application/problem+json`)

| Method + path | Who | Success | Errors / notes |
|---|---|---|---|
| `GET /ingest?submittedBy=&status=&source=&batchId=&limit=&cursor=` | own jobs; others' with `ingest.read`, `ingest.admin` or `admin.pipeline` | 200 `IngestJobPage` `{items, nextCursor}`, newest first | `submittedBy` is `me` (default), `all`, or a user id. `all` or someone else's id without one of those → 403 `PERMISSION_REQUIRED`. Bad cursor → 400 |
| `GET /ingest/{id}` | submitter, or `ingest.read` / `ingest.admin` / `admin.pipeline` | 200 `IngestJob` | 404 for anyone else and for other tenants |
| `POST /ingest/{id}/retry?fromStage=` | submitter, or `ingest.admin` / `admin.pipeline` | **202** `IngestJob` (status `queued`), `Location: /api/v1/ingest/{id}` | **Idempotency-Key required** (CORE's `@Idempotent` store; a replay returns the first 202). 409 `INGEST_NOT_RETRYABLE` when `retryable` is false. 400 when `fromStage` is not in the profile or comes after the failed stage. 404 as for GET |
| `POST /ingest/{id}/cancel` | submitter, or `ingest.admin` / `admin.pipeline` | 200 `IngestJob` (status `cancelled`) | Accepted for `queued`, `running`, `review` and `failed`. A second cancel returns 200 with the same job, and writes no second audit row. 409 `INGEST_NOT_CANCELLABLE` for `completed`. 404 as for GET. Idempotency-Key is optional |

#### `IngestJob` fields added for "My uploads" (T2.43)

All fields from Phase 1 are kept. These are added:

| Field | Type | Meaning |
|---|---|---|
| `filename` | string | File name of the primary item |
| `failure` | `{code, message, stage, at}` or null | The last error. Set only when `status` is `failed` |
| `retryable` | boolean | Retry would be accepted. The job is `failed`, its last code is in `MANUALLY_RETRYABLE_CODES` (`INTERNAL`, `STAGE_TIMEOUT`) or was marked retryable, and the job has attempts left (10 stage attempts per job, retries included) |
| `cancellable` | boolean | Cancel would be accepted (`queued`, `running`, `review`, `failed`) |
| `completedAt` | datetime or null | When the job became `completed`, `failed` or `cancelled` |

Other fields "My uploads" uses: `status`, `stage`, `documentId`, `createdAt`, `updatedAt`, `errors[]` (history)
and `runs[]` (timeline).

**Malware (demo step 7).** An EICAR upload ends with `status: failed`,
`failure: {code: 'MALWARE', stage: 'scan', message: 'malware detected: <signature>'}`, `retryable: false`
and `documentId: null`. The file is in the quarantine volume (`tenants/<t>/quarantine/<uploadId>`). The UI shows
"Failed: malware detected (quarantined)" and disables Retry. Suggested texts per `failure.code`:

| Code | Text |
|---|---|
| `MALWARE` | Failed: malware detected (quarantined) |
| `UNSUPPORTED_TYPE` | Failed: file type not supported |
| `FILE_TOO_LARGE` | Failed: file too large |
| `SIZE_MISMATCH` / `CHECKSUM_MISMATCH` | Failed: the upload was incomplete |
| `CORRUPT_FILE` | Failed: the file is damaged |
| `TARGET_NOT_FOUND` | Failed: the folder or document is no longer available |
| `DOCUMENT_LOCKED` | Failed: the document is checked out by someone else |
| `QUOTA_EXCEEDED` | Failed: storage quota exceeded |
| `STAGE_TIMEOUT` / `INTERNAL` / `MAX_ATTEMPTS` | Failed: processing error |

#### Semantics

- **Retry.**
  - The job goes back to `queued`, at `fromStage`; by default that is the stage that failed. `completedAt` is
    cleared. `errors[]` keeps its history, and stage attempts keep counting.
  - When the job has registered a document, PIPE asks CORE (`CoreIngestPort.requestTransition`) to move it to
    `processing`. CORE allows this from `failed`. For `new_version` jobs it only sets `processingStage`.
  - Re-running earlier stages is safe: `scan` is skipped when the blob is already clean, and `register` is
    idempotent on the job id.
  - Audited as `ingest.retried`, with `{fromStage, failedStage, code, submittedBy}`.
- **Cancel.**
  - The job becomes `cancelled`. A stage that is still running finishes its work, but its results are dropped:
    the orchestrator treats deliveries for terminal jobs as stale.
  - A document registered by a `minimal` job that had not failed yet is moved to `failed`, with reason
    `CANCELLED`, through `requestTransition`.
  - Audited as `ingest.cancelled`, with `{status (previous), stage, submittedBy}`.
  - No outbox event is emitted. `ingest.cancelled` is not in the §3.4 catalogue; it is a candidate for later.

### 11.2 Port: `PipeAccessPort.hasPermission` (reconciled at integration)

`PipeAccessPort` (`packages/core/src/content/ports.ts`) has one required method for system permissions:

```ts
/** System permission check (D-16), tenant-scoped. CORE's authorization v1 owns the answer. */
hasPermission(principal: Principal, permission: string): Promise<boolean>;
```

- `CorePipeAccessAdapter(folders, documents, authz?)` delegates to `AuthorizationService.hasPermission`
  (authorization v1: the principal's groups and roles resolved by `PrincipalDirectory`, 60 s cache, `NOTIFY
  acl_cache` invalidation). Without `authz` (hand-built test adapters) it reads `principal.permissions`.
- The permissions are CORE's catalogue (`@dms/domain/iam`), exported for PIPE from `@dms/contracts`:
  - `INGEST_READ_PERMISSIONS` = `ingest.read`, `ingest.admin`, `admin.pipeline`: see everyone's jobs (roles
    admin and auditor);
  - `INGEST_OPERATE_PERMISSIONS` = `ingest.admin`, `admin.pipeline`: retry and cancel everyone's jobs (role
    admin);
  - `INGEST_ADMIN_PERMISSION` = `admin.pipeline` (D-16, kept as an alias of the full ingest admin).

### 11.3 Error codes (added to `packages/contracts/src/errors.ts`)

- `INGEST_NOT_RETRYABLE` (409)
- `INGEST_NOT_CANCELLABLE` (409)

### 11.4 Audit actions

- `ingest.retried` (resource `ingest_job`; the actor is the caller)
- `ingest.cancelled` (resource `ingest_job`; the actor is the caller)

### 11.5 Cross-tenant checks for `pnpm test:isolation` (T2.09)

`tools/isolation/checks/pipe.mjs` exports `async function run(ctx)`, which returns `{name, ok, details}[]`.

`ctx` is the contract between CORE's harness and this module. Every field is optional; a check whose inputs
are missing reports `ok: true` with `details: 'skipped: …'`.

```js
{
  sql: async (text, params, { tenantId } = {}) => rows,  // as dms_api; tenantId → set_config('app.tenant_id')
  platformSql: async (text, params) => rows,             // as dms_platform (BYPASSRLS), for pgboss.* and outbox
  s3: { headObject: async (bucket, key) => boolean },    // optional
  tenants: {
    acme:   { id, origin, host?, headers: { Authorization } | { Cookie, csrf header }, rootFolderId },
    globex: { id, origin, host?, headers, rootFolderId },
  },
  fetch: globalThis.fetch,                               // defaults to the global fetch
  fixturePdf: Buffer,                                    // optional; a small generated PDF by default
}
```

The checks:

1. Every `file_blob.storage_key`, `upload.staging_key` and `rendition` key in each tenant starts with
   `tenants/<tenant id>/`, after the `staging/` or `derived/` prefix where one applies.
2. A presigned upload target (`POST /uploads`) on each host only names that tenant's prefix.
3. The same PDF ingested in acme and globex gives one `file_blob` row per tenant with the same sha256, and two
   different storage keys, each under its own tenant prefix.
4. Every pg-boss job in the `ingest.*` and `upload.*` queues has a `tenantId` in its envelope, and every
   PIPE outbox event (`ingest.*` and `rendition.created`) has `tenant_id` set, matching `payload.tenantId` when
   one is present.
5. acme's upload, ingest-job and document content ids, fetched on the globex host with globex credentials, get
   404 or 401, never 200 or 302. The ingest job ids are also tried with `POST …/retry` and `POST …/cancel`.

In `pnpm test:isolation` this module runs through `checks/pipe-harness.mjs` (§9). The same rules run in-process in `apps/api/src/pipe.int.test.ts`, in the describe block "cross-tenant isolation, PIPE rules (T2.09)" (Testcontainers). T2.20 is covered there too, in "ingest operations (T2.20)".

## 12. Web app (T2.40–T2.43)

The screens use the generated `@dms/api-client` model for every wire shape; `packages/api-client/src/phase2/`
keeps thin ETag-aware wrappers (`api.ts`) and UI-only helpers (`types.ts`: rights, presets, permission list,
aliases such as `TrashedDocument = DocumentListItem`). The MSW mocks are in
`packages/api-client/src/mocks/{identity,phase2}.ts`.

### 12.0 Conventions used by the UI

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

### 12.1 `GET /me` (CORE §2.2)

`Me & { groups?: [{id,name}], roles?: [{id,key,name}], permissions?: string[] }` is read by `useAccess()`.
Missing fields count as "no permissions".

### 12.2 ACL and principals (CORE §2.1)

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

`entries[].principal` has the same `Principal` shape as `/principals` (generated model), and `id` is null for
`everyone`.

### 12.3 Move, trash, restore (CORE §2.3)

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

Activity labels: `document.moved` ("Moved to {{path}}", from `details.toName`, the target folder's name; CORE's
`details.to` is the folder id), `document.trashed`, `document.restored`, and `acl.changed`.

### 12.4 Identity admin (CORE §2.2)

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

`GET /permissions` is not called yet. It could replace the static list, but labels come
from `locales/*.json` `permissionNames.*` either way.

The UI does not cover groups admin or named ACLs (`/groups`, `/acls`). They are not in the T2.42 scope.

### 12.5 Ingest operations (PIPE §11)

| Endpoint | Client |
|---|---|
| `GET /ingest?submittedBy=me&status=&cursor&limit` | `listMyIngestJobs` → `IngestJobPage` |
| `POST /ingest/{id}/retry?fromStage=` | `retryIngestJob(id, {fromStage?, idempotencyKey?})`, always with an `Idempotency-Key`; 409 `INGEST_NOT_RETRYABLE` → `problems.INGEST_NOT_RETRYABLE` |
| `POST /ingest/{id}/cancel` | `cancelIngestJob(id)`; 409 `INGEST_NOT_CANCELLABLE` → `problems.INGEST_NOT_CANCELLABLE` |

Display rules:
- The file column shows `job.filename` (falls back to the primary item's name).
- Retry is shown for failed jobs and enabled only when `job.retryable` is true (`isRetryable`).
- Cancel is shown when `job.cancellable` is true and the job is not `failed` (`isCancellable`): PIPE also
  accepts cancelling a failed job, but the UI keeps it visible as failed.
- The failure text is "Failed: " plus the message for `job.failure.code` (falls back to `errors.at(-1)`). For
  `MALWARE` that gives "Failed: malware detected (quarantined)".
- The list polls while any job is not final.

### 12.6 Mock world (VITE_MOCK=1)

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
