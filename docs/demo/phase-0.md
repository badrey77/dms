# Phase 0 demo: multi-tenant walking skeleton

Two tenants, **acme** (local accounts) and **globex** (single sign-on through a simulated corporate IdP). Each has its
own Keycloak realm and subdomain. Each user sees only their own tenant's empty folder tree. Row-level security
enforces tenant isolation in the database.

Automated version: `pnpm demo:verify 0` (API/database probes + this script in headless Chromium).

## Prerequisites

- Docker Desktop, running, with at least 8 GB of RAM for containers.
- Node 22 and pnpm 9 (`corepack enable`). They run the `pnpm demo:*` helpers only; the app itself runs in containers.
- Free ports: 8080 (app), 8180 (Keycloak), 5432 (Postgres), 9000/9001 (MinIO), 8025/1025 (Mailpit).
  If 8080 is taken, set `DMS_EDGE_PORT` (for example 8088) **before** `pnpm demo:phase0` and use that port in the
  URLs below. The tenants' redirect URIs follow it.
- Browser: Chrome, Edge and Firefox resolve `*.localhost` to your machine on their own. **Safari** does not: add this
  line to `/etc/hosts` first:

  ```
  127.0.0.1 acme.localhost globex.localhost nope.localhost platform.localhost auth.localhost
  ```

  Command-line tools (curl, PowerShell `Invoke-WebRequest`) may not resolve `*.localhost` either. Use a browser, or
  `curl --resolve acme.localhost:8080:127.0.0.1 ...`.

## Run

PowerShell (Windows) or any shell:

```powershell
git clone https://github.com/badrey77/dms
cd dms
pnpm i
pnpm demo:phase0
```

`demo:phase0` drops the database and object-storage volumes, builds the images one at a time (set `DMS_PARALLEL_BUILD=1` for a parallel build), starts the stack
(`docker compose -f infra/docker-compose.yml --profile app up -d --no-build --wait`), applies the migrations (one-shot
`migrate` service), provisions both tenants and prints this checklist. The first run takes several minutes; ClamAV
needs up to about 3 minutes to become healthy. Use `pnpm demo:phase0 --no-reset` to keep existing data (provisioning
is idempotent).

On another port (PowerShell):

```powershell
$env:DMS_EDGE_PORT = "8088"; pnpm demo:phase0
```

## Steps

1. **Start.** Run `pnpm demo:phase0` as above. It ends with "Phase 0 stack is up."
2. **Health.** Run `docker compose -f infra/docker-compose.yml ps`.
   Expected: postgres, keycloak, mailpit, minio, clamav, imaging, api, worker, web, console and edge are all
   `healthy`. `migrate` and `minio-bootstrap` show `Exited (0)` (one-shot jobs).
   Open http://acme.localhost:8080/health/ready.
   Expected: `{"status":"ok","checks":{"db":{"status":"ok"},"s3":{"status":"ok"}}}`.
3. **Acme sign-in.** Open http://acme.localhost:8080.
   Expected: you are redirected to the **Acme Corp** Keycloak login (`auth.localhost:8180/realms/t-acme`).
   Sign in as `alice` / `demo`.
   Expected: the top bar shows **"Acme Corp"** and **"Alice Martin"**. **Browse** shows the root folder "Acme Corp"
   and "This folder is empty".
4. **Globex is separate.** In the same browser, open http://globex.localhost:8080.
   Expected: you are **not** signed in (cookies are per subdomain). The Globex login page offers
   **"Globex SSO"**. Click it, then sign in as `gina` / `demo` at the simulated corporate IdP (realm `ext-globex`).
   Expected: the shell shows **"Globex Inc"**. Browse shows the empty root "Globex Inc".
5. **Separate realms.** Sign out on globex (user menu → Sign out). On the Globex login page, try `alice` / `demo`
   directly in the username/password form.
   Expected: "Invalid username or password." alice exists only in the acme realm.
6. **Isolation probe.** Run `pnpm demo:cross-tenant-probe`.
   Expected: every line reads `PASS`:
   - alice's acme session cookie used on globex → `401`;
   - an access token issued to alice by the acme realm works on acme (`200`) and is refused by globex (`401`);
   - in `psql` as `dms_api` with no tenant set, `select count(*) from folder` returns `0`; with acme's tenant id set,
     it returns `1` (acme's root only).

   To run the query yourself:

   ```powershell
   docker compose -f infra/docker-compose.yml exec postgres psql postgresql://dms_api:dms_api@localhost:5432/dms -c "select count(*) from folder"
   ```

7. **Errors.** In a private window, open http://acme.localhost:8080/api/v1/me.
   Expected: `401` with an `application/problem+json` body (`"code":"UNAUTHENTICATED"`).
   Open http://nope.localhost:8080.
   Expected: the "Workspace not found" page.
8. **(Optional) Platform console.** Open http://platform.localhost:8080.
   Expected: the platform console shell ("Platform console", nothing to manage yet). Operator sign-in
   (`operator` / `demo`, realm `platform`) arrives with the console features in Phase 7.

## Accounts

| Tenant | Users (password `demo`) | How they sign in |
|---|---|---|
| acme | `admin`, `alice`, `bob`, `ivan`, `maria`, `rita`, `audrey` | acme realm login form |
| globex | `gina`, `gary` | "Globex SSO" (realm `ext-globex`), user created on first login |
| platform | `operator` | Phase 7 |

Other consoles: Keycloak admin http://auth.localhost:8180 (`admin` / `admin`), Mailpit http://localhost:8025,
MinIO http://localhost:9001 (`minioadmin` / `minioadmin-dev-only`).

## Stop and clean up

```powershell
pnpm demo:down                                                        # stop, keep data
docker compose -f infra/docker-compose.yml --profile app down -v     # stop and delete all volumes
```

## Troubleshooting

- **"port is already allocated" / "ports are not available".** Another program or an older stack uses the port.
  Stop it (`docker ps`), or for the app port set `DMS_EDGE_PORT`.
- **A tenant URL shows "Workspace not found" right after provisioning.** Unknown hosts are cached for 5 seconds;
  reload.
- **Logs:** `docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api` (or `worker`, `keycloak`, `edge`).
- **After changing `infra/postgres/init`**, the database volume must be recreated: `pnpm demo:phase0` does this.
