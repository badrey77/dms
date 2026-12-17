# Phase 7 interfaces: tenant onboarding and the platform console

CORE stream (T7.01 to T7.07, T7.90). The OpenAPI document (`packages/contracts/openapi.json`) and the generated client
(`packages/api-client`, tags `platform` and `tenant`) are the source of truth for shapes; this page lists what the PIPE and
UI streams build against. Zod schemas live in `packages/contracts/src/platform.ts`.

## 1. Platform API `/platform/v1` (host `platform.localhost`)

Auth: bearer token of realm `platform` (`PLATFORM_REALM`), issuer `<KEYCLOAK_PUBLIC_URL>/realms/platform`, client
`dms-console` (console SPA, confidential in dev) or `dms-platform-cli` (public, direct grant; scripts and probes). The
role `platform-operator` is read from `roles` or `realm_access.roles`. Missing/invalid token: 401; token without the role:
403 `PLATFORM_FORBIDDEN`. Tenant tokens and tenant session cookies are rejected here (401); `/platform/v1` on a tenant
host is 404. Every mutating route writes a `platform_audit_event` (also `GET /audit`).

| Route | Notes |
|---|---|
| `GET /me` | operator subject, name, email |
| `GET /plans` | plan definitions (`trial`, `standard`, `enterprise`) with their `QuotaValues` |
| `GET /tenants?limit&cursor&status&q` | list: status, domain, plan, storage used, users |
| `POST /tenants` | `{slug, name, plan?, adminEmail}` -> **202** with the tenant (status `provisioning`); 409 `SLUG_TAKEN`, 422 on a reserved or invalid slug |
| `GET /tenants/{id}` | detail: quota (effective + overrides), usage, provisioning steps/attempts/error |
| `PATCH /tenants/{id}` | `{name?, plan?, quotaOverrides?}`; `quotaOverrides` replaces the whole override set (`{}` = follow the plan); overrides are re-applied on a plan change |
| `POST /tenants/{id}/suspend` | `{reason}`; revokes web sessions, Keycloak `logout-all`; emits `tenant.suspended` |
| `POST /tenants/{id}/reactivate` | emits `tenant.reactivated` |
| `POST /tenants/{id}/retry-provisioning` | for status `failed`; 202 |
| `GET /tenants/{id}/usage?from&to` | daily history from `tenant_usage_daily` |
| `POST /usage/meter` | `{day?}` runs the metering now (the scheduled job does the same, 00:10 UTC); returns `{day, tenants, reported, failed, webhook}` |
| `GET /audit?limit&cursor&tenantId&action` | the platform audit log |
| `GET /support-grants?status` , `POST /tenants/{id}/support-grants` , `POST /support-grants/{gid}/revoke` | see section 5 |

## 2. Provisioning (T7.02, D-39)

`POST /tenants` inserts the tenant (`provisioning`) and queues the pg-boss job `platform.provision`
(`PLATFORM_PROVISION`, payload `{tenantId}`, 4 retries; without a queue the service runs the job inline). The job is a
resumable state machine: the completed steps are stored in `tenant.provision_steps`, each step is idempotent:
`rows` (domain, quota), `realm` (from `tenant-realm-template.json`), `kms`, `seed` (root folder, roles, default stamps,
admin role), `invite`, `activate`. After the last retry the status is `failed` with `provision_error`; `retry-provisioning`
resumes. The first admin gets two emails through Mailpit: "Your <Name> workspace is ready" (sent by the API,
`NOTIFY_SMTP_*`) and Keycloak's own action email; required actions `UPDATE_PASSWORD` and `CONFIGURE_TOTP`. The CLI
`pnpm tenant:create` reuses `TenantProvisioningService.provision()` (no invitation email, unchanged behaviour).

**KMS key hook (PIPE T7.20).** `packages/core/src/tenancy/kms.port.ts`:

```ts
export const TENANT_KMS_PORT = Symbol('TenantKmsPort');
interface TenantKmsPort {
  ensureKey(tenant: { id: string; slug: string }): Promise<string | null>; // idempotent; result -> tenant.kms_key_ref
  scheduleDeletion?(tenant: { id: string; slug: string }): Promise<void>;
}
```

Today the provider is `NOOP_TENANT_KMS` (returns null). PIPE binds its implementation by providing `TENANT_KMS_PORT` in the
module that imports `TenancyModule` (the service injects it with `@Optional()`).

## 3. Quotas (T7.04, D-38)

Plans in `tenant_plan`; `tenant_quota` holds the effective values (plan + overrides) per tenant: `storageBytes`,
`documents`, `users`, `ocrPagesPerMonth` (null = unlimited), `maxFileBytes`, `filesPerBatch`, `ingestConcurrency`,
`apiRatePerMinute`. Defaults: trial 5 users / 5 GB / 1k OCR pages; standard 100 users / 500 GB / 50k pages.

* `QUOTA_EXCEEDED` (HTTP 422) problem, with `limit: {metric, limit, used, requested?}` and a message such as
  "Storage quota exceeded (20 MB)". Metrics: `storageBytes`, `users`, `maxFileBytes`, ... Upload creation and `/ingest`
  (api side) and user creation/invitation check it.
* `RATE_LIMITED` (429, `Retry-After`): per-tenant token bucket (`apiRatePerMinute`), in process. Counts feed
  `tenant_usage_daily.api_calls` (flushed every 20 s).
* 80% warning: the metering job emits `tenant.quota_warning` once per metric (flag in `tenant_quota.warned`, cleared
  when usage drops below 80%).
* `GET /api/v1/tenant/usage` (permission `admin.tenant`): `{plan, quota, usage, meters[], warnings}` with, per metric,
  `used`, `limit` (null = unlimited), `ratio`.

**Quota check API for the worker (PIPE T7.21).** From `@dms/core`:

```ts
assertStorageQuota(trx, requestedBytes): Promise<void>   // throws AppError QUOTA_EXCEEDED (422); counts stored bytes + requested
assertUserQuota(trx): Promise<void>
storageUsedBytes(trx): Promise<number>
```

`trx` is a tenant transaction (`Db.tx({tenantId})`). The limits are readable from tenant transactions through the
security-barrier view `tenant_upload_limits` (`max_file_bytes`, `files_per_batch`, `storage_bytes`, `documents`, `users`);
`ingest_concurrency` is in `tenant_quota` (platform role). The worker's `scan` stage should call `assertStorageQuota` with
the file size so a batch that slipped past the API check still fails with `QUOTA_EXCEEDED` on that item (not a retry).
Fair-share (in-flight caps per tenant) is PIPE's; the effective `ingestConcurrency` is the cap to apply.

## 4. Usage metering and webhook (T7.05)

`tenant_usage_daily (tenant_id, day, storage_bytes, documents, users, active_users, ocr_pages, ingest_jobs, api_calls)`,
upserted by the metering job (re-running a day recomputes it). `ocr_pages` is 0 until Phase 8. For every active tenant one
webhook is POSTed to `USAGE_WEBHOOK_URL` (unset: no webhook; the demo compose sets `http://webhook-sink:8099/hook`):

```
POST <USAGE_WEBHOOK_URL>
content-type: application/json
x-dms-event: tenant.usage_reported
x-dms-delivery: <uuid>
x-dms-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with USAGE_WEBHOOK_SECRET>
body: event envelope; payload {tenantId, slug, plan, day, storageBytes, documents, users, activeUsers, ocrPages, ingestJobs, apiCalls}
```

Receivers reject a timestamp more than 10 minutes old and dedupe on `(tenantId, day)`. `pnpm demo:meter-usage` runs the
metering through the API and lists what the sink (`tools/demo/webhook-sink.mjs`, :8099) received.

## 5. Support access (T7.07)

Operator: `POST /platform/v1/tenants/{id}/support-grants {reason}` -> grant `requested`. Tenant admin (`admin.tenant`):
`GET /api/v1/tenant/support-access`, `POST .../{gid}/approve {durationMinutes}` (5 min to 7 days, default 60), `.../deny`, `.../revoke`.
While a grant is `approved` and not expired, the operator's **platform-realm token works on the tenant host**: it maps to
a synthetic tenant user "Support: <name>" with no permissions of its own, read-only (GET/HEAD only; other methods give
403 `SUPPORT_ACCESS_READ_ONLY`, no grant gives 401). Audited twice: tenant `audit_event` (`support_access.requested`,
`.approved`, `.denied`, `.revoked`, `.session_started` at most hourly per operator) and `platform_audit_event`.

## 6. Tenant admin API `/api/v1/tenant` (permission `admin.tenant`, held by the `admin` role)

| Route | Notes |
|---|---|
| `GET /tenant`, `PATCH /tenant {name}` | settings and branding (`name`, `logoUrl`, `plan`, `domain`); rename also updates the realm attribute `dms.tenantName` |
| `GET /tenant/logo` (public), `PUT /tenant/logo {contentType, dataBase64}`, `DELETE /tenant/logo` | PNG/JPEG/WebP/SVG up to 256 KiB, magic bytes checked, SVG with scripts refused; realm attribute `dms.logoUrl` for the login theme (T7.43) |
| `GET /tenant/usage` | section 3 |
| `GET/POST /tenant/idps`, `GET/PATCH/DELETE /tenant/idps/{alias}` | OIDC (`issuer`, `clientId`, `clientSecret`, scopes) and SAML (`ssoUrl`, `signingCertificate`, `entityId`); secrets are never returned; `managesUsers` default false (true makes local invitations 422 `EXTERNAL_IDP_MANAGED`) |
| `PUT /tenant/idps/{alias}/mappers` | `{mappers: [{name, kind: attribute\|group, claim, userAttribute? \| value?, group?}]}` replaces the set (Keycloak `user-attribute` / `advanced-group` mappers) |
| `POST /tenant/idps/{alias}/test`, `POST /tenant/idps/test` | `{ok, message, details}`; OIDC: discovery + JWKS reachable; unreachable: ok=false (the unsaved variant answers 422 `IDP_UNREACHABLE` for malformed input) |
| `GET /tenant/support-access` etc. | section 5 |

Invitations keep using `POST /api/v1/users/invitations` (it now also checks the user cap). A suspended tenant answers
every tenant route with 403 `TENANT_SUSPENDED` (the login page and `/health` excepted); the directory cache is 5 s
in-process and 60 s across processes.

## 7. Events (outbox, `packages/contracts/src/events/tenancy.ts`)

`tenant.suspended {tenantId, slug, reason}`, `tenant.reactivated {tenantId, slug}`,
`tenant.quota_warning {metric, used, limit, ratio}` (tenant-scoped), `tenant.usage_reported` (section 4).

## 8. Worker

`PlatformJobs` (`apps/worker/src/jobs/platform.job.ts`): `platform.provision` handler and the `platform.meter_usage` cron
(`10 0 * * *`). Jobs of suspended tenants are **deferred** (re-sent with `startAfter` 60 s) by the registry wrappers
(`job-registry.ts`), and `ActiveTenantProvider.isSuspended?` lets fan-out skip them.

## 9. Demo seed (T7.90)

`pnpm demo:phase7` (on top of `demo:phase6`): realm `platform` (`operator` / `demo`), client `dms-platform-cli`, realm
`ext-initech` (issuer `http://auth.localhost:8180/realms/ext-initech`, client `t-initech-broker`, secret
`initech-broker-secret`, users `ines` / `ivo`, password `demo`, groups `engineering`, `staff`), the 25 MB fixture
`tools/demo/fixtures/big-25mb.pdf` (generated, git-ignored) and the compose service `webhook-sink` (:8099).

## 10. Known gaps

* `ocrPagesThisMonth` is always 0 (OCR arrives in Phase 8).
* The rate limiter is per process (a multi-instance deployment needs a shared counter).
* Fan-out of scheduled jobs does not yet skip suspended tenants in every job; the registry wrapper defers instead.
* The key for tenant KMS is the no-op until PIPE T7.20.

## PIPE additions (T7.20 - T7.22)

**Per-tenant SSE-KMS keys (T7.20).** Opt-in; the default stack keeps the single-key SSE-S3 dev setup.

| Env | Default | Meaning |
|---|---|---|
| `KMS_MODE` | `none` | `kes`: provisioning step `kms` creates one key per tenant in MinIO KES and stores its name in `tenant.kms_key_ref` |
| `KES_ENDPOINT` | `https://localhost:7373` | KES API |
| `KES_API_KEY` | none | API key of the `dms` identity (policy: create/delete/describe/list keys) |
| `KES_CA_FILE` | none | PEM of the CA (the dev self-signed certificate) |
| `KES_KEY_PREFIX` | `dms-tenant-` | key name = `<prefix><tenantId>` |

* `KesTenantKms` (`@dms/core`) implements `TENANT_KMS_PORT`; `ensureKey` is idempotent (KES "key already exists" is success),
  `scheduleDeletion` calls `DELETE /v1/key/delete/<name>` (404 = done). `TenancyModule` selects it with `KMS_MODE=kes`, otherwise `NOOP_TENANT_KMS`.
* Writes: with `KMS_MODE=kes` the S3 blob store asks `TenantKeyRefs.refOf(tenantId)` (cached 60 s) and sends
  `aws:kms` + key id on put/copy/multipart/presigned PUT; a tenant without a ref uses the server default.
  `S3BlobStoreOptions.encryption` now also accepts an async resolver (`AsyncEncryptionResolver`).
* Compose: `sh infra/kes/gen-dev-certs.sh` (writes `infra/kes/dev/*`, gitignored), then
  `docker compose --env-file infra/kes/dev/kms.env -f infra/docker-compose.yml -f infra/compose/kms.yml --profile kms up -d`.
  The override replaces MinIO's `MINIO_KMS_SECRET_KEY` by the KES endpoint (MinIO takes one KMS backend). Not exercised against a live KES in CI.

**Quota in the worker and fair share (T7.21).**

* `scan` calls `assertStorageQuota(trx, size)` (skipped when the blob already exists: dedup is free). Over the limit the item fails
  permanently: job `failed`, error `{stage: 'scan', code: 'QUOTA_EXCEEDED'}`, the upload is consumed, no retry.
* Fair share (`apps/worker/src/job-registry.ts`, `fair-share.ts`): `tenantManaged(..., { fairShare: true })` on `ingest.normalize` and
  `ingest.ocr` (`HEAVY_STAGES`). A tenant has at most `tenant_quota.ingest_concurrency` heavy jobs in flight per worker process (the cap
  is the weight: trial 2, standard 4, enterprise 8; no quota row: `DEFAULT_TENANT_CONCURRENCY` = 4). Over the cap the job is sent again with
  `startAfter: FAIR_DEFER_SECONDS` (3 s) instead of holding a slot, so a flooding tenant cannot starve another. pg-boss
  `perTenantConcurrency` (8) stays as the cross-replica ceiling. `ActiveTenantProvider.ingestConcurrency?(tenantId)` (cached 15 s in `TenantDirectory`).
* `rendition.render` has no queue today (renditions are rendered inside the stages); add it to `HEAVY_STAGES`-style registration when it gets one.

**Volumes in the platform console (T7.22).** `volume` was already a platform table and `tenant_volume` the per-tenant mapping; migration `0025`
grants `dms_platform` access to `tenant_volume`. New routes (tag `platform`, operator token, platform host only, audited in `platform_audit_event`):

| Route | Audit action |
|---|---|
| `GET /platform/v1/volumes` (with `tenantCount`) | |
| `POST /platform/v1/volumes` `{name, role, bucket, prefix?, isDefault?}` (409 duplicate name, 400 bad bucket) | `volume.created` |
| `PATCH /platform/v1/volumes/{id}` `{status}` (409 for a default volume) | `volume.status_changed` |
| `GET /platform/v1/tenants/{id}/volumes` | |
| `PUT /platform/v1/tenants/{id}/volumes/{role}` `{volumeId}` (400 wrong role, 409 volume not active) | `tenant.volume_assigned` |
| `DELETE /platform/v1/tenants/{id}/volumes/{role}` (404 nothing assigned) | `tenant.volume_unassigned` |

Only new writes follow a mapping change; stored objects keep the volume of their `file_blob` row. The bucket must exist (infrastructure).

## UI additions (T7.40 - T7.43)

**Console** (`apps/console`, host `platform.localhost`, the edge already routes the host to the console and `/platform` to the API).

| Route | What |
|---|---|
| `/` | signed out: "Platform console" with **Sign in**; signed in: redirects to `/tenants` |
| `/tenants` | list (status, plan, storage used; polls every 2 s while a tenant is Provisioning), **New tenant** (name, slug, plan, first admin e-mail; the dialog follows `GET /tenants/{id}` until Active or Failed) |
| `/tenants/:id` | status banners (suspended reason, failed + attempts, provisioning), overview + plan change, **quota overrides** (empty = plan value; storage and largest file are typed in MB), usage meters and three 30-day charts (`/tenants/{id}/usage`), volumes (`/tenants/{id}/volumes`), support access (request with reason, withdraw/revoke), Suspend (reason) / Reactivate / Retry provisioning |
| `/audit` | `GET /platform/v1/audit?limit=100` |
| `/signin-callback` | OIDC redirect URI (not under `/auth/`: the edge sends that prefix to the API) |

* Sign-in: authorization code + PKCE (S256) from the browser against `http://auth.localhost:8180/realms/platform` (override `VITE_PLATFORM_ISSUER`),
  client `dms-console`, tokens in `sessionStorage`, silent refresh with the refresh token; the access token goes out as `Authorization: Bearer`
  through `setBearerTokenProvider` (new in `@dms/api-client`; the tenant web app never sets it and keeps the BFF cookie session).
* Mock mode (`pnpm --filter @dms/console dev:mock`, `build:mock`): MSW, no Keycloak; "Sign in" is a flag in `sessionStorage`.
  Knobs: `dms.mock.provisionMs` (Provisioning duration, default 1500; a slug containing `fail` fails once, then Retry succeeds).

**Web admin** (permission `admin.tenant`, 403 page otherwise; nav entries under "Admin"):

| Route | What |
|---|---|
| `/admin/idps` | list, **Add identity provider** (OIDC: issuer, client id/secret, scopes; SAML: SSO URL, entity id, certificate), **Test connection** (also per row: shows `ok:false` messages and the 422 `IDP_UNREACHABLE` problem as "Identity provider unreachable"), **Mappers** (group / attribute, `PUT .../mappers`), delete; links to Admin → Users for local invitations |
| `/admin/branding` | rename (`PATCH /tenant`), logo upload (PNG/JPEG/WebP/SVG, 256 KiB, checked client-side too) and removal; the header shows the logo from the public `GET /api/v1/tenant/logo` (falls back to the DMS mark on 404) and the name from the session |
| `/admin/support-access` | pending requests: **Approve** (1 h, 4 h, 1 day, 7 days), **Deny**, **Revoke** (approved) |
| `/admin/usage` | the four meters against the quota (`GET /tenant/usage`, refetched each minute), "at 80%" warning and "quota reached" banners, other limits |

* `QUOTA_EXCEEDED`: the upload dialog and every `problemMessage` use the server's `detail` ("Storage quota exceeded (20 MB)").
* `TENANT_SUSPENDED` on any call (query or mutation) swaps the app for the full-page "Workspace suspended / This workspace is suspended ..." with a retry button.
* `SUPPORT_ACCESS_READ_ONLY` (and `RATE_LIMITED`, `IDP_UNREACHABLE`) have messages in `problems.*`; a write during a support session shows it as the usual error toast/banner.

**Login theme** (T7.43): `infra/keycloak/themes/dms/login` (parent `keycloak`), mounted by `infra/compose/core.yml`, selected by `loginTheme: "dms"` in the
tenant realm template. `template.ftl` reads `realm.attributes['dms.tenantName']` / `['dms.logoUrl']` and falls back to the realm display name
(provisioning sets it to the tenant name). Not exercised against a live Keycloak: if the login bean does not expose realm attributes in your Keycloak
version only the logo is missing.

**Contract notes / mismatches found**

* `dms-console` was a *confidential* client with a dev secret: a browser SPA cannot hold a secret, so it is now a public client with PKCE
  (`infra/keycloak/realms/platform.json`; `tools/demo/phase7.mjs` also flips an already-imported realm).
* The hand-written permission list of the client (`PERMISSION_NAMES`) lacked `admin.tenant`; added (the mock admin role then holds it).
* `GET /platform/v1/audit` answers `AuditPage` (tenant audit shape: `occurredAt`, `action`, `actor.displayName`, `details`) with `limit` and `before` (a number), not `cursor`.
* `GET /platform/v1/tenants/{id}` embeds `usage` as a full `TenantUsage` (meters, plan, quota), which the console reuses for the meters.
* The generated model gives `IdpOutput.config` as `{[key: string]: unknown}` and `CreateIdp.config` as a `oneOf`; the UI builds it from the `kind`.
* `listPlatformTenants` takes no parameters in the generated client (the `status` / `q` filters are not in the OpenAPI document); the console filters nothing server-side yet.
* The console's UI strings are English only (no i18n resources yet); the web admin pages are translated (en, fr).

**Tests.** `pnpm --filter @dms/web test` (phase7.test.tsx: usage warning and quota reached, IdP unreachable then add/delete, support approve, rename, suspended page),
`pnpm --filter @dms/console test` (sign-in, list, create with Provisioning to Active, quota/suspend/reactivate, support request and audit), mock Playwright
`E2E_PORT=4392 pnpm --filter @dms/web exec playwright test e2e/phase7.spec.ts` and `E2E_PORT=4393 pnpm --filter @dms/console test:e2e` (axe on every new route and dialog),
real-stack `apps/web/e2e/demo/phase7.demo.ts` (steps 1, 2, 3 scripted through the Keycloak Admin API plus TOTP, 4, 6, 8; picked up by `pnpm demo:verify 7`).
The demo script was written against the contract and not run against the live stack by the UI stream.
