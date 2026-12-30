# Phase 2 demo: permissions and admin

Groups and roles, ACLs with inheritance, identity administration, move and trash, the tamper-evident audit log and
tenant isolation. The demo runs in **acme**, with **globex** as the other tenant.

Automated version: `pnpm demo:verify 2` runs, against the seeded stack, the cross-tenant probe, `pnpm test:isolation`,
`pnpm audit:verify`, then the browser script `apps/web/e2e/demo/phase2.demo.ts` (headless Chromium, the
MASTER_PLAN Phase 2 script, see [Browser script](#browser-script-master_plan-steps)). It changes the data (bob
gets Reader on `invoice-acme.pdf`, ivan gets Indexer, a "Moved by demo" folder, an EICAR upload), so run
`pnpm demo:phase2` again before a manual walkthrough.

Expected end of a passing run:

```text
149 passed, 2 warnings, 0 failed
Tenant isolation: OK
OK     acme         sealed     41  unsealed    0  head 41 …
OK     globex       sealed     42  unsealed    0  head 42 …
  8 passed
Phase 2 demo: all steps verified
```

## Run

```powershell
pnpm i
pnpm demo:phase2
```

`demo:phase2` runs the Phase 0 stack script (reset, build, start, migrate, provision acme and globex), then seeds
through the API:

| Tenant | Users (password `demo`) | Groups | Roles |
|---|---|---|---|
| acme | admin, alice, bob, ivan, maria, rita, audrey | finance (alice, maria), hr (alice, bob): Keycloak groups, synced from the `groups` claim at login | admin (bootstrap, `admin@acme.test`), audrey: auditor, ivan: none |
| globex | gina, gary (button "Globex SSO") | finance (gina), hr (gina, gary): local groups | gina: admin (bootstrap) |

Both tenants get `Finance` (group finance and role admin Owner) / `Invoices 2026` with `invoice-acme.pdf` and
`invoice-acme-v2.pdf`, and `HR` (group hr and role admin Owner) / `Contracts` with `scan-receipt.png`. The root is
"All users: Viewer, Administrator: Owner". The script prints the URL of acme's Finance invoice.

## Checklist

1. **Group-based access.** alice (finance, hr) opens the printed Finance document URL: it opens. bob (hr) opens the
   same URL: "not found" (404, the document's existence is not revealed). ivan sees neither Finance nor HR in the
   tree.
2. **Permissions dialog.** As admin, Finance → Permissions: entries "finance: Owner", "Administrator: Owner", not
   inherited. `Invoices 2026` shows "Inherited from Finance". Add bob as Viewer on Invoices 2026 (this breaks
   inheritance) → bob sees it; "Restore inheritance" → bob loses it again.
3. **Lock-out guard.** Try to save Finance's ACL with only "All users: Reader" → refused: at least one entry must
   keep "Manage permissions".
4. **Admin.** Users: alice shows groups finance, hr. Roles: four system roles (Administrator, Indexer, Records
   manager, Auditor); create "ACL admin" with `admin.acls`, give it to ivan → ivan's `/api/v1/me` lists the
   permission.
5. **Deactivate.** Deactivate bob → bob's next click shows "account disabled" (403 `ACCOUNT_DISABLED`); reactivate
   → bob continues without signing in again. Deactivating yourself, or the last admin, is refused.
6. **Move.** As admin, move `Invoices 2026` into `HR` → it now inherits HR's ACL: maria (finance only) loses it,
   bob (hr) gains it. Move it back.
7. **Trash.** alice deletes `invoice-acme-v2.pdf` → Trash (`GET /documents?trashedBy=me`) lists it with its folder;
   restore → back in the folder with its previous status. Deleting a non-empty folder is refused.
8. **Audit log.** There is no audit screen yet (the audit explorer is Phase 15): as audrey (auditor), open
   http://acme.localhost:8080/api/v1/audit (add `?resourceId=<document id>` for one document). The ACL changes
   (`acl.changed`), the deactivation (`user.status_changed`), the moves (`folder.moved`, `document.moved`, whose
   details carry the target folder's `toName`), `document.trashed` / `document.restored` are there; sealed items
   carry `sealSeq` (the sealer runs every 5 s). ivan gets 403 `PERMISSION_REQUIRED` on `/api/v1/audit`.
9. **Tamper evidence.**
   ```powershell
   pnpm audit:verify          # OK for acme and globex
   pnpm demo:tamper-audit     # edits one sealed acme row as the database superuser
   pnpm audit:verify          # BROKEN acme: first broken link at that seq (hash_mismatch); globex OK; exit code 1
   ```
   For example: `BROKEN acme sealed 62 … first broken link: seq 63 (hash_mismatch) audit event …`. The chain stays
   broken: reset with `pnpm demo:phase2`.
10. **Isolation.** Open the printed acme Finance path (`/documents/<id>`) on http://globex.localhost:8080 as gina
    ("Globex SSO"): "Not found". Then `pnpm test:isolation`: every API operation called from globex with acme's ids
    answers 404 (401 with acme's session on the globex host); RLS coverage, tenant-less reads, tenant ids on outbox
    events and jobs, tenant-prefixed object keys and presigned URLs (≤ 60 s), per-tenant dedup; and PIPE's checks
    (a fresh PDF ingested in both tenants gives two blobs under separate prefixes, presigned upload targets, tenantId
    on ingest jobs and PIPE events, acme upload/ingest/content ids answered 404/401 on globex, retry/cancel
    included). Report: `149 passed, 2 warnings, 0 failed` / `Tenant isolation: OK`. The two warnings are not leaks:
    `POST /acls` rejects the probe body before any lookup (400), and page text is not implemented yet (501, no
    lookup). PIPE's probe ingests into a throw-away `_isolation-<run>` folder per tenant and trashes it afterwards,
    so admin's and gina's Trash list `isolation.pdf` after a run.

## Browser script (MASTER_PLAN steps)

`apps/web/e2e/demo/phase2.demo.ts` follows the MASTER_PLAN Phase 2 demo script on the real stack; each user keeps
their own browser context, like separate browsers:

| MASTER_PLAN step | What the script checks |
|---|---|
| 2 | bob: Browse shows HR, not Finance; the Finance URL shows "Not found" |
| 3 | alice: Finance document → ⋯ → Permissions…: "Inherited from Finance"; Break inheritance, add bob as Reader, Save |
| 4 | bob reloads: the document opens read-only, Download available, Check out hidden |
| 5 | alice: Move to… (keyboard dialog) into `Finance/Moved by demo`, drag it back onto `Invoices 2026` in the tree, Delete, Trash → Restore; the Activity tab lists "Restored from trash", "Moved to trash", "Moved" (with "Moved to <folder>") |
| 6 | admin: Admin → Users: deactivate bob → bob's next click shows "Your account is disabled"; reactivate; Admin → Roles: give ivan Indexer |
| 7 | alice uploads `eicar.pdf` → "Finished: 0 added, 1 failed."; My uploads: "Failed: malware detected (quarantined)", Retry disabled |
| 10 | gina (Globex SSO) opens the acme document path on the globex host: "Not found" |

MASTER_PLAN steps 8 and 9 (audit verify and the audit API) are checks 8 and 9 above; the `audit:verify` part runs
in `demo:verify 2`. My uploads (`/uploads`) also offers Retry for retryable failures (`retryable`, with an
Idempotency-Key) and Cancel for queued or running jobs (`POST /ingest/{id}/cancel`).

Stop: `pnpm demo:down`.

## Deleting permanently (documents.purge)

The Trash only hides a document. An administrator can destroy it: **Delete permanently** on a row (type the document name) or
**Empty trash** (type `EMPTY TRASH`; this is the whole workspace trash, not only your own). It cannot be undone; records and
documents under legal hold are refused. From the server: `node dist/cli/devms-purge.js --tenant <slug> --document <id> --gc-now`
in the api container. Details: `docs/planning/doc-purge-interfaces.md`.
