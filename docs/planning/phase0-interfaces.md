# Phase 0 interfaces (CORE stream): as built

This file records how the agreed Phase 0 interfaces were implemented and where the implementation adds to or differs from the agreement. The OpenAPI document `packages/contracts/openapi.json` is the contract for HTTP shapes.

## Tenant resolution (T0.13)

- Tenant host is `<slug>.<BASE_DOMAIN>` (`BASE_DOMAIN=localhost`). Lookup is by `tenant_domain.domain` (port stripped, lowercased), cached `TENANT_CACHE_TTL_SECONDS` (negative results too).
- Unknown host → `404 TENANT_NOT_FOUND`. Suspended → `403 TENANT_SUSPENDED`. A tenant still `provisioning` is treated as not found.
- `platform.<BASE_DOMAIN>` serves only `/platform/v1/*` (none exist yet, so 404 `NOT_FOUND`); tenant hosts never serve `/platform/v1`.
- `/health/*` and `/metrics` answer on any host.
- **The proxy must forward `Host` including the port** (`proxy_set_header Host $http_host;`): redirect URIs and cookie scope are derived from it. `TRUST_PROXY` controls `X-Forwarded-Proto`.

## Errors

RFC 9457 `application/problem+json` `{type, title, status, code, detail?, instance?}` with `type = urn:dms:problem:<kebab-code>`. Validation failures add `errors: [{path, message, code}]` (`400 VALIDATION_FAILED`). Codes: `packages/contracts/src/errors.ts`.

## BFF auth (T0.08)

| Endpoint | Behaviour |
|---|---|
| `GET /auth/login?returnTo=/path` | 302 to `http://auth.localhost:8180/realms/t-<slug>/protocol/openid-connect/auth` (PKCE S256, state, nonce). Sets a sealed short-lived `dms_login` cookie. `returnTo` must be a same-origin path, otherwise `/`. |
| `GET /auth/callback` | Exchanges the code, checks the issuer equals the Host tenant's, JIT-upserts the user, creates the session, sets `dms_sid` + `dms_csrf`, 302 to `returnTo`. |
| `GET /auth/session` | `{authenticated:true,user:{id,displayName,email},tenant:{slug,name},expiresAt}` or `401` problem. |
| `POST /auth/logout` | Requires `X-CSRF-Token` = cookie `dms_csrf` (else `403 CSRF_TOKEN_INVALID`). **Returns `200 {redirectUrl}`** (Keycloak end-session URL with `id_token_hint`) instead of a 302, so the SPA can navigate after an XHR. Clears cookies. |

- Cookies: `dms_sid` HttpOnly, SameSite=Lax, Path=/, host-only (no Domain). `dms_csrf` is readable by JS. With `COOKIE_SECURE=true` (production) the names become `__Host-dms_sid` / `__Host-dms_csrf`.
- Every unsafe method authenticated by session cookie needs `X-CSRF-Token` (global guard), not only logout.
- Sessions: `web_session` (tenant-owned, RLS). The cookie holds a random token; the DB stores its SHA-256. IdP tokens are sealed (AES-256-GCM, key from `SECRETS_KEY`). Idle `SESSION_IDLE_MINUTES`, absolute `SESSION_ABSOLUTE_HOURS`; the access token is refreshed on expiry.
- Bearer: `Authorization: Bearer <access token>` of realm `t-<slug>` of the Host tenant only (issuer, `aud`/`azp` = `dms-web`, `typ=Bearer`, JWKS). An acme token or acme session on globex → 401.
- `GET /api/v1/me` → `{user, tenant}`.

## Folders (T0.09)

- `GET /api/v1/folders/root` → `Folder {id,name,parentId:null,path,createdAt}`; the root is named after the tenant.
- `GET /api/v1/folders/{id}` → `Folder & {ancestors: FolderRef[]}` (root first).
- `GET /api/v1/folders/{id}/children?cursor&limit` → `{items:[{kind:'folder',id,name,updatedAt}], nextCursor}`; ordered by `lower(name), id`; `limit` default 50, max 200; cursor opaque.
- **`path` is the readable name path** (`/Acme Corp/Finance`); the DB `ltree` path of dashless UUIDs is internal.
- Another tenant's id → 404 (RLS hides the row).
- Phase 1 endpoints (`POST/PATCH /folders`, `/documents/*`, check-in, activity) exist as `501 NOT_IMPLEMENTED` stubs with their final DTOs (T0.11), so the client can be generated now.

## Packages

- `@dms/db`: `TenantContext {tenantId; userId?}`, `Db.tx<T>(ctx, fn, opts?)` (`opts.readOnly`), `Tx`, `TenantTxRunner<TTx = Tx> { tx<T>(ctx, fn: (trx: TTx) => Promise<T>) }`. It matches PIPE's `TenantTxRunner` (`trx: unknown`) structurally: pass the `Db` instance (or `TenantDb`) to `@dms/queue`; the `trx` it receives is a Kysely transaction. `@dms/db/platform` (BYPASSRLS `dms_platform`) may be imported only from `packages/core/src/tenancy` (dependency-cruiser rule). `@dms/db/testing`: Testcontainers Postgres, migrated template, cloning, RLS coverage check.
- `@dms/contracts`: `EventEnvelope<T>` (`tenantId: string | null`, null = platform event), registry, problem, pagination, ETag helpers, Phase 1 DTOs. **On merge, `src/index.ts` must also `export * from './content/index.js'` and `'./ingest/index.js'` (PIPE DTOs).**
- `@dms/core`:
  - `CoreModule.forRoot({env, mode: 'http' | 'standalone'})`; `RequestContext` (CLS) and `TenantDb` (`tx`/`read` in the current tenant context).
  - **`CORE_INGEST_PORT`** (`CoreIngestPort`: `registerFromIngest`, `fileFromIngest`, `requestTransition`, each taking the caller's `trx`); Phase 0 binds `NotImplementedCoreIngestPort`.
  - Any app importing `@dms/core` (the worker) must depend on `@nestjs/platform-express` too, or pnpm resolves a second `@nestjs/core` and `ClsModule` fails with "can't resolve HttpAdapterHost".
- `apps/api`: `HEALTH_INDICATORS` multi-provider token: PIPE registers `{name, check(): Promise<void>}` for S3 / queue and `/health/ready` reports them (503 on failure).
- `@dms/testing`: `createTestDatabase()`, `TestIssuer` (per-realm discovery + JWKS + signed access tokens), `createTestTenant()` (platform rows + root ACL/folder, `withTenant`), `startMinio()`.

## Database roles and grants

- Migrations run as `dms_owner` (`DATABASE_URL_OWNER`). The API uses `dms_api` (`DATABASE_URL`) and, in tenancy code only, `dms_platform` (`DATABASE_URL_PLATFORM`).
- Schema `pgboss` (owner `dms_worker`): `dms_api` and `dms_worker` have USAGE + CREATE; default privileges give each of them full DML on what the other (or pg-boss run by either) creates; `dms_platform` and `dms_relay` get USAGE + DML. Set up in `infra/postgres/init/03-pgboss.sql` (init scripts only run on an empty volume: recreate it).

## Keycloak

- Realm `t-<slug>` from `infra/keycloak/tenant-realm-template.json`; `sslRequired` comes from `KEYCLOAK_SSL_REQUIRED` (default `none` outside production, `external` in production) because Keycloak refuses http IdP URLs otherwise.
- The API reaches Keycloak at `KEYCLOAK_INTERNAL_URL` (`http://localhost:8180` on the host, `http://keycloak:8080` in compose) and rewrites URLs from `KEYCLOAK_PUBLIC_URL` (`http://auth.localhost:8180`). Brokered IdP back-channel URLs use `KEYCLOAK_SELF_URL` (`http://localhost:8080`, Keycloak calling itself).
- Keycloak sets `Secure` cookies over http; browsers accept them on `*.localhost`, curl does not. `tools/dev/login-flow.mjs` drives the real login headlessly.

## Provisioning (T0.14)

```
pnpm --filter @dms/api build
pnpm tenant:create acme --name "Acme Corp" --user "alice:Alice Martin" --user "bob:Bob Brown" --password demo
pnpm tenant:create globex --name "Globex Inc" --idp oidc:http://auth.localhost:8180/realms/ext-globex \
  --idp-client-id t-globex-broker --idp-client-secret globex-broker-secret --idp-alias globex-sso --idp-name "Globex SSO"
```

Idempotent: a re-run reports no changes. Writes a `tenant.provisioned` platform audit event carrying the event envelope.
