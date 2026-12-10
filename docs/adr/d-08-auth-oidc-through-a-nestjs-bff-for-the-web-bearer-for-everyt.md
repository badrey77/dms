# D-08 Auth: OIDC through a NestJS BFF for the web, bearer for everything else

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-08](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - `apps/api` hosts `/auth/login`, `/auth/callback`, `/auth/session` and `/auth/logout` (unversioned, same origin as the SPA) using `openid-client`, Authorization Code + PKCE, with a **confidential** Keycloak client `dms-web`.
  - Sessions are server-side in Postgres (`web_session`: id, user_id, encrypted refresh/access token, csrf_secret, idle and absolute expiry).
  - The cookie is `__Host-dms_sid`, with `HttpOnly; Secure; SameSite=Lax`. Mutations require an `X-CSRF-Token` header.
  - Defaults: idle 30 min, absolute 10 h, silent refresh with the refresh token.
  - One `PrincipalResolver` accepts **either** the session cookie **or** `Authorization: Bearer <JWT>` (validated with JWKS through `jose`, for the SDK, integrations, tests and mobile). Both produce the same `Principal {userId, groupIds, roleIds, permissions}`.
  - The user is provisioned just-in-time. Groups come from the `groups` claim at login and on refresh (SCIM later, Q-02).
  - `<img>`, `<a>` and SSE work through the cookie.

- **Revised 2026-12-10 by D-35:** the issuer and client are per tenant (realm `t-<slug>`); the cookie is host-only per subdomain; session and token must match the Host tenant.

- **Implementation (Phase 0):** `packages/auth` (openid-client v6 + PKCE, jose bearer verification) and `apps/api/src/auth` (BFF endpoints, host-only `dms_sid` cookie, double-submit CSRF `dms_csrf`).
