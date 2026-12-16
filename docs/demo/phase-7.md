# Phase 7 demo: tenant onboarding and the platform console

Operators create and govern tenants without engineers; a tenant admin connects the company's own identity provider and
invites local users; quotas, usage metering with a signed webhook, suspension and time-boxed support access work.

Automated version: `pnpm demo:verify 7` runs the cross-tenant probe, `pnpm test:isolation` (every OpenAPI operation, plus
the **platform** module: tenant tokens and sessions cannot reach `/platform/v1`, an operator token cannot read tenant
data without an approved grant, globex's admin routes only show globex data), the API probe
`tools/demo/phase7-probe.mjs` (platform API, quota, metering and webhook, suspend/reactivate, support access; it restores
what it changes and creates no tenant), then the browser script `apps/web/e2e/demo/phase7.demo.ts` when the UI stream has
delivered it. The browser script covers steps 1, 2, 4, 6 and 8 (step 3 is scripted: the Keycloak Admin API gives ian a password and he
enrols TOTP with a code computed from the displayed secret); the invitation e-mail itself is covered by the integration test
`apps/api/src/phase7.int.test.ts` and by hand below.

API reference: [`docs/planning/phase7-interfaces.md`](../planning/phase7-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase7
```

`demo:phase7` runs `demo:phase6` (the stack, acme and globex, users, documents), then:

| What | Where | Why |
|---|---|---|
| Realm **platform**, operator `operator` / `demo`, client `dms-platform-cli` for scripts | Keycloak | steps 1, 2, 6 to 9 |
| Realm **ext-initech** simulating Initech's corporate IdP: users `ines` / `demo` (groups engineering, staff) and `ivo` / `demo` | Keycloak | step 4 |
| `tools/demo/fixtures/big-25mb.pdf` (25 MB, generated, git-ignored) | fixtures | step 6 |
| Webhook sink on http://localhost:8099 (compose service `webhook-sink`) | app profile | step 7 |

It prints the issuer and client for step 4:

```
Issuer          http://auth.localhost:8180/realms/ext-initech
Client ID       t-initech-broker
Client secret   initech-broker-secret
```

## Steps

1. Open http://platform.localhost:8080, press **Sign in** and sign in as `operator` / `demo`. Expected: the tenant list with Acme and
   Globex, each with status, plan and storage used.
2. **Tenants → New tenant**: name "Initech" (the slug `initech` follows), plan Trial, first admin `ian@initech.test`. Expected: status
   *Provisioning*, then *Active* within about 30 s. Mailpit (http://localhost:8025) shows "Your Initech workspace is
   ready" (and Keycloak's action email).
3. Open the email link, set a password and enrol TOTP (required for admins). Expected: you land on
   http://initech.localhost:8080 with an empty root "Initech".
4. As ian, **Admin → Identity providers → Add OIDC provider** with the issuer and client printed by the seed, then
   **Test connection** and **Save**. Sign out. Expected: the Initech login offers "Sign in with Initech SSO". Sign in as
   `ines` / `demo` through it: a just-in-time user whose groups come from the claim; ian sees ines under
   **Admin → Users**.
5. ian: **Admin → Users → Invite** `lou@initech.test` (local account). Expected: an invitation email in Mailpit; lou
   sets a password and signs in.
6. Operator: open Initech, in **Quota** type `20` in **Storage (MB)** and **Save quota**. As ian, upload `tools/demo/fixtures/big-25mb.pdf`. Expected:
   "Storage quota exceeded (20 MB)"; **Admin → Usage** shows the current use against 20 MB.
7. `pnpm demo:meter-usage`. Expected: the sink at http://localhost:8099 lists `tenant.usage_reported` for acme, globex
   and initech, each with a valid signature.
8. Operator: on the Initech page press **Suspend** (a reason is required). Expected: ian's next click shows "This workspace is suspended"; Acme users are
   unaffected. **Reactivate**.
9. (Optional) Operator: on the Initech page press **Request support access** (reason "ticket 42"). ian approves it under
   **Admin → Support access** for 1 h. The operator can browse Initech read-only; the Initech audit log and the platform
   audit log both record the session.

Without the console UI (the UI stream's `apps/console`), the same steps run through the API with the operator token:

```powershell
$t = (curl.exe -s -d "grant_type=password&client_id=dms-platform-cli&username=operator&password=demo" http://localhost:8180/realms/platform/protocol/openid-connect/token | ConvertFrom-Json).access_token
curl.exe -s -H "Authorization: Bearer $t" -H "Content-Type: application/json" -d '{"slug":"initech","name":"Initech","plan":"trial","adminEmail":"ian@initech.test"}' http://platform.localhost:8080/platform/v1/tenants
```

## Known limits

* OCR pages are not metered until Phase 8.
* The API rate limiter is per process.
* Per-tenant KMS keys are a no-op until the pipeline stream fills the key port (T7.20).
* A tenant cannot be deleted yet (only suspended).
