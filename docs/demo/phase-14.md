# Phase 14 demo: retention schedules, records and legal holds

Rita, the records manager, creates the schedule **INV-7Y** (7 years from creation, destroy, approval required) and assigns it to the Invoice template, declares one invoice a record (its content freezes),
and puts a legal hold **Case 2026-17** on the folder Finance / Invoices 2026. Alice, a clerk, can still see the held invoices but cannot delete them.

Automated version: `pnpm demo:verify 14` runs the cross-tenant probe, `pnpm test:isolation`, and `tools/demo/phase14-probe.mjs` (every API step below, with its own folder, invoices, schedule and hold, cleaned up afterwards;
the one declared record stays because a record is permanent). The browser script `apps/web/e2e/demo/phase14.demo.ts` belongs to the UI stream.

API reference: [`docs/planning/phase14-interfaces.md`](../planning/phase14-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase14           # full reset and seed
pnpm demo:phase14 --only    # only the Phase 14 setup, on a stack already seeded with Phase 13
```

The database migration `0035` runs with the `migrate` service; recreate the API and worker containers once so they run the new code
(`docker compose -f infra/docker-compose.yml --profile app up -d api worker`): the worker runs the `records` consumer and the `holds.reconcile` and `retention.recompute` jobs.

`demo:phase14` runs `demo:phase13`, then:

| What | Detail |
|---|---|
| `rita` | system role **Records manager** (`records.manage`, `records.legal_hold`) |
| Folder **Finance / Invoices 2026** | the ACL of Finance, plus `rita` as owner (the preset that includes `manageRecords`) and `alice` as editor |
| Invoices **INV-2601 to INV-2604** | generated like the Phase 12 fixture, filed in that folder and **Active** (the invoice approval that starts on filing is cancelled: a document in a workflow cannot be declared) |

Not created on purpose: the schedule INV-7Y and the hold "Case 2026-17". Sign in at http://acme.localhost:8080 as `rita` / `demo` (records manager), `alice` / `demo` (clerk) or `admin` / `demo`.

## Steps

1. **Retention schedule and impact.** As `rita`: **Admin -> Retention -> New**: code `INV-7Y`, trigger "created", period 7 years, action destroy, approval required. Assign it to the template **Invoice**.
   Expected: the impact preview says "affects ~N documents" (at least the four seeded invoices) before you confirm.
   API: `POST /api/v1/retention-schedules`; `POST /api/v1/retention-schedules/{id}/impact` `{targetType: "template", targetId}` -> `affected`, `sample[]`; `POST /api/v1/retention-schedules/{id}/assignments`.
2. **Records tab and declare.** Open an invoice -> **Records**. Expected: schedule INV-7Y, source "Template: Invoice", due date 7 years after creation. **Declare record**: status **Retained**; **Check out** and **Edit** are disabled with
   "Record: content frozen". The API refuses the same actions with `409 RECORD_FROZEN` (check-out, check-in, new version, restore version, rename, move, metadata, tags, links, redaction, delete).
   API: `GET /api/v1/documents/{id}/records`; `POST /api/v1/documents/{id}/declare-record`; `actions.<action>.reason.code` on the document.
3. **Legal hold.** **Records -> Legal holds -> New**: name `Case 2026-17`, scope folder **Finance / Invoices 2026**. Expected: a held-items count (the folder's documents) and the held list.
   API: `POST /api/v1/legal-holds` `{name, scope: {folders: [{id}]}}` -> `itemCount`; `GET /api/v1/legal-holds/{id}/items`.
4. **Delete refused.** Sign in as `alice` and try to delete a held invoice. Expected: **Delete** is disabled with "Under legal hold: Case 2026-17"; the API answers `409 LEGAL_HOLD_ACTIVE` with `holds: [{id, name}]`. Release the hold as `rita`
   (a reason is required): alice can delete again; the declared record stays frozen (`RECORD_FROZEN`).
   API: `DELETE /api/v1/documents/{id}` as alice; `POST /api/v1/legal-holds/{id}/release` `{reason}`.

## Behind the scenes

- A document filed or moved into a held folder is protected at once (the single-document routes evaluate folder and document scopes live); the held list and the pill follow within seconds (the `records` consumer) or at the next
  `holds.reconcile` (every 5 minutes). A document that leaves a held folder stays held until the release.
- Due dates are stored on the document (`disposition_due_at`) and recomputed when a schedule, an assignment, the folder or the template changes. `pnpm demo:clock +8y` moves "now"; Phase 15 lists what is due then.
- Not in Phase 14: disposition (Phase 15), `event` retention triggers (the clock never starts), undeclaring a record (not allowed), and a purge job (none exists yet).
