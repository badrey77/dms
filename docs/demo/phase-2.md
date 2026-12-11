# Phase 2 demo: permissions and admin

Groups and roles, ACLs with inheritance, identity administration, move and trash, the tamper-evident audit log and
tenant isolation. The demo runs in **acme**, with **globex** as the other tenant.

Automated version: `pnpm demo:verify 2` (the cross-tenant probe, `pnpm test:isolation`, `pnpm audit:verify`, then
the browser script `apps/web/e2e/demo/phase2.demo.ts` when it exists).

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
8. **Audit log.** audrey (auditor) opens the Audit log: the ACL changes, the deactivation and the moves are there,
   each with its seal position. ivan gets 403 on `/api/v1/audit`.
9. **Tamper evidence.**
   ```powershell
   pnpm audit:verify          # OK for acme and globex
   pnpm demo:tamper-audit     # edits one sealed acme row as the database superuser
   pnpm audit:verify          # BROKEN acme: first broken link at that seq (hash_mismatch); globex OK
   ```
10. **Isolation.** `pnpm test:isolation`: every API operation called from globex with acme's ids answers 404 (401
    with acme's session on the globex host); RLS coverage, tenant-less reads, tenant ids on outbox events and jobs,
    tenant-prefixed object keys and presigned URLs (≤ 60 s), per-tenant dedup (the invoice is stored once per
    tenant).

Stop: `pnpm demo:down`.
