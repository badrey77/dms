# Phase 7 demo: tenant onboarding and the platform console

Operators create and govern tenants without engineers; a tenant admin connects the company's own identity provider and
invites local users; quotas, usage metering with a signed webhook, suspension and time-boxed support access work.

Automated version: `pnpm demo:verify 7` runs the cross-tenant probe, `pnpm test:isolation` (every OpenAPI operation, plus
the **platform** module: tenant tokens and sessions cannot reach `/platform/v1`, an operator token cannot read tenant
data without an approved grant, globex's admin routes only show globex data), the API probe
`tools/demo/phase7-probe.mjs` (platform API, quota, metering and webhook, suspend/reactivate, support access; it restores
what it changes and creates no tenant), then the browser script `apps/web/e2e/demo/phase7.demo.ts`. The browser script
covers steps 1, 2, 4, 6 and 8 (step 3 is scripted: the Keycloak Admin API gives ian a password and he enrols TOTP with a
code computed from the displayed secret). It is re-runnable on the same stack: Initech is reused (and reactivated if a
previous run stopped half-way), ian's TOTP is reset, the Initech SSO provider is deleted, re-added and ines is re-linked
to it, the 20 MB override is removed at the end. Steps 3 (the e-mail link), 5, 7 and 9 were checked by hand on the
integrated stack; the invitation e-mail is also covered by `apps/api/src/phase7.int.test.ts`.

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
   ready" and Keycloak's "Update Your Account" (the set-password + TOTP link). The login pages of the workspace use the
   DMS theme with the tenant name in the header.
3. Open the "Update Your Account" email link, enrol TOTP (scan the QR code or use "Unable to scan?" for the key) and
   set a password (required for admins). Keycloak ends on "Your account has been updated". Open
   http://initech.localhost:8080 and sign in as `ian@initech.test` with the password and a TOTP code. Expected: the
   workspace with an empty root "Initech".
4. As ian, **Admin → Identity providers → Add OIDC provider** with the issuer and client printed by the seed, then
   **Test connection** and **Save**. Sign out. Expected: the Initech login offers "Sign in with Initech SSO". Sign in as
   `ines` / `demo` through it: a just-in-time user whose groups come from the claim; ian sees ines under
   **Admin → Users**.
5. ian: **Admin → Users → Invite user**, email `lou@initech.test`, display name "Lou", **Send invitation**. Expected:
   an "Update Your Account" email to lou in Mailpit; lou sets a password (no TOTP: not an admin), then signs in on
   http://initech.localhost:8080.
6. Operator: open Initech, in **Quota** type `20` in **Storage (MB)** and **Save quota**. As ian, upload `tools/demo/fixtures/big-25mb.pdf`. Expected:
   "Storage quota exceeded (20 MB)"; **Admin → Usage** shows the current use against 20 MB.
7. `pnpm demo:meter-usage`. Expected: the sink at http://localhost:8099 lists `tenant.usage_reported` for acme, globex
   and initech, each with a valid signature.
8. Operator: on the Initech page press **Suspend** (a reason is required), then **Suspend workspace**. Expected: ian's next
   request shows the full page "Workspace suspended" / "This workspace is suspended" (pages already loaded in the last
   30 s come from the browser cache: reload if a click shows nothing); Acme users are unaffected. **Reactivate**.
9. (Optional) Operator: on the Initech page press **Request support access**, reason "ticket 42", **Send request**. ian
   approves it under **Admin → Support access** (**Approve**, 1 h). The operator's token then works read-only on the
   Initech API (there is no browser sign-in for operators on a workspace):

   ```powershell
   $t = (curl.exe -s -d "grant_type=password&client_id=dms-platform-cli&username=operator&password=demo" http://localhost:8180/realms/platform/protocol/openid-connect/token | ConvertFrom-Json).access_token
   curl.exe -s -H "Authorization: Bearer $t" http://initech.localhost:8080/api/v1/folders/root          # 200
   curl.exe -s -X POST -H "Authorization: Bearer $t" -H "Content-Type: application/json" -d '{}' http://initech.localhost:8080/api/v1/folders   # 403 SUPPORT_ACCESS_READ_ONLY
   ```

   The Initech audit log (`support_access.requested`, `.approved`, `.session_started`) and the console's **Audit** page
   both record it.

The same steps run through the API with the operator token (curl.exe resolves `*.localhost` to loopback):

```powershell
$t = (curl.exe -s -d "grant_type=password&client_id=dms-platform-cli&username=operator&password=demo" http://localhost:8180/realms/platform/protocol/openid-connect/token | ConvertFrom-Json).access_token
curl.exe -s -H "Authorization: Bearer $t" -H "Content-Type: application/json" -d '{"slug":"initech","name":"Initech","plan":"trial","adminEmail":"ian@initech.test"}' http://platform.localhost:8080/platform/v1/tenants
```

## Known limits

* OCR pages are not metered until Phase 8.
* The API rate limiter is per process.
* Per-tenant KMS keys: `KMS_MODE=none` (default) is a no-op; `KMS_MODE=kes` with the `kms` compose profile
  (`infra/compose/kms.yml`, `infra/kes/gen-dev-certs.sh`) binds MinIO KES but has not been run on the integrated stack.
* `PATCH /platform/v1/tenants/{id}` `quotaOverrides` replaces the whole override set (`{}` = follow the plan).
* A tenant cannot be deleted yet (only suspended).
