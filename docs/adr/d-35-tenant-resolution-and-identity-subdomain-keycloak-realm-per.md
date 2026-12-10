# D-35 Tenant resolution and identity: subdomain, Keycloak realm per tenant (revises D-08, D-16; answers Q-02)

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-35](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Resolution.**
  - The Host `<slug>.<base-domain>` (in dev, `acme.localhost`) is looked up in `tenant_domain` (cached 60 s) to set the `TenantContext`.
  - An unknown host returns 404. A suspended tenant returns 403 `TENANT_SUSPENDED`.
  - `platform.<base-domain>` serves the platform console and `/platform/v1`.
  - Custom domains (`docs.acme.com`) come later (Q-31).
- **Identity broker.** **Keycloak with one realm per tenant** (`t-<slug>`), plus a `platform` realm for operators.
  - Each tenant realm provides **local accounts** as the small-tenant fallback: password policy, email verification and TOTP (optional for users, required for tenant admins).
  - Each realm also brokers the tenant's **own IdPs** (OIDC, for example Entra ID or Okta; and SAML 2.0). Tenant admins configure them through our API, which drives the Keycloak Admin API.
  - The app only ever speaks OIDC, to the tenant's issuer.
- **Justification.**
  1. **One protocol in the app.** SAML, passwords, MFA, recovery and brokering stay in a hardened product instead of our code.
  2. **Isolation per realm.** Users, sessions, password policy, login branding and IdP config are separated, so one tenant's misconfiguration cannot affect another.

- **Implementation (Phase 0):** `TenantResolutionMiddleware`; realm `t-<slug>` rendered from `infra/keycloak/tenant-realm-template.json`; token issuer must equal the Host tenant (bearer and session).
