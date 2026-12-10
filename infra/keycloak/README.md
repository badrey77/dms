# Keycloak (D-35)

- `realms/*.json` are imported at startup (`start-dev --import-realm`):
  - `platform`: operators (user `operator` / `demo`, role `platform-operator`, client `dms-console`).
  - `ext-globex`: a **simulated corporate IdP** for tenant globex (users `gina`, `gary` / `demo`, broker client `t-globex-broker`).
- `tenant-realm-template.json` is **not** imported. Provisioning (`pnpm tenant:create`, D-39) renders it into realm `t-<slug>`
  through the Admin API. Placeholders (`${slug}`, `${tenantName}`, `${clientSecret}`, `${smtpHost}`, `${smtpPort}`, `${sslRequired}`) are
  replaced in every string. Any array entry containing `${origin}` is expanded once per configured tenant origin
  (`TENANT_ORIGINS`, e.g. `http://{slug}.localhost:8080`). Bump `dms.templateVersion` when the template changes.
- Hostname: `KC_HOSTNAME=http://auth.localhost:8180` with a dynamic backchannel, so the browser sees `auth.localhost:8180`
  (the issuer) while the API reaches Keycloak at `keycloak:8080` (compose) or `localhost:8180` (host).
