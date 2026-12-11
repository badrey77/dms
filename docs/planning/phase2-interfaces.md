# Phase 2 interfaces (CORE stream; for PIPE, UI and integration)

Status: CURRENT, kept up to date while Phase 2 is built (CORE steps T2.01–T2.09, T2.90).
`packages/contracts/openapi.json` stays the contract for HTTP shapes; the Zod sources are in
`packages/contracts/src/{acl,principals,admin,audit,file-operations,iam}.ts`.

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

Activity (`GET /documents/{id}/activity`) now also shows `document.moved`, `document.trashed`,
`document.restored`, `acl.changed` (document ACL edits).

## 3. Authorization v1 (T2.03) — ports for PIPE

- **Principal** (`@dms/auth` `Principal`) now carries `groupIds`, `roleIds` and `permissions` (session and
  bearer alike), loaded by `PrincipalDirectory` (`core/iam`), cached 60 s per `tenant:<id>:user:<id>` and
  invalidated through `NOTIFY acl_cache` (payload `{"tenantId","userId"|null}`) on membership, role, status and
  ACL changes. `readableAclIds` is cached 60 s per tenant and principal set, flushed per tenant on `acl_cache`.
- **`AuthorizationService.hasPermission(principal, permission)`** (sync, from the principal) and
  **`requirePermission(permission)`** (throws 403 `PERMISSION_REQUIRED`, denial audited).
- **`PipeAccessPort.hasPermission?(trx, userId, permission)`** — new, optional, implemented by
  `CorePipeAccessAdapter`. PIPE checks `'ingest.read'` (see other users' jobs: admin, auditor) and
  `'ingest.admin'` (retry/cancel other users' jobs: admin). Existing methods unchanged.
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
**Extension point for PIPE:** add a module exporting `{ name, run(ctx) }` and append it to `CHECKS`; `ctx` gives
`acme`/`globex` sessions, seeded ids, `psql(role, ...sql)`, `check(name, ok, detail)`.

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
