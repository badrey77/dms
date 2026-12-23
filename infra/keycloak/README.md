# Keycloak (D-35)

- `realms/*.json` are imported at startup (`start-dev --import-realm`):
  - `platform`: operators (user `operator` / `demo`, role `platform-operator`, client `dms-console`).
  - `ext-globex`: a **simulated corporate IdP** for tenant globex (users `gina`, `gary` / `demo`, broker client `t-globex-broker`).
- `tenant-realm-template.json` is **not** imported. Provisioning (`pnpm tenant:create`, D-39) renders it into realm `t-<slug>`
  through the Admin API. Placeholders (`${slug}`, `${tenantName}`, `${clientSecret}`, `${smtpHost}`, `${smtpPort}`, `${sslRequired}`) are
  replaced in every string. Any array entry containing `${origin}` is expanded once per configured tenant origin
  (`TENANT_ORIGINS`, e.g. `http://{slug}.localhost:8080`). Bump `dms.templateVersion` when the template changes (v2: realm internationalization with `en`, `fr`, `ar`).
- Hostname: `KC_HOSTNAME=http://auth.localhost:8180` with a dynamic backchannel, so the browser sees `auth.localhost:8180`
  (the issuer) while the API reaches Keycloak at `keycloak:8080` (compose) or `localhost:8180` (host).

## Login theme (T7.43)

`themes/dms/login` extends the classic login theme and prints the tenant's name and logo above the sign-in card. It reads the
realm attributes `dms.tenantName` and `dms.logoUrl` (kept in sync by `PATCH /api/v1/tenant` and `PUT /api/v1/tenant/logo`) and falls
back to the realm display name, which provisioning sets to the tenant name. The tenant realm template selects it (`loginTheme: dms`);
compose mounts the directory at `/opt/keycloak/themes/dms`. A Keycloak without the mount falls back to its default theme.
Not exercised against a live Keycloak in CI: if `realm.attributes` is not exposed to the login bean of your Keycloak version, the
display-name fallback applies and only the logo is missing.
