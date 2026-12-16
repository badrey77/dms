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
| `PATCH /tenants/{id}` | `{name?, plan?, quotaOverrides?}`; overrides are re-applied on a plan change |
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
