# Phase 14 demo: retention schedules, records and legal holds

Rita, the records manager, creates the schedule **INV-7Y** (7 years from creation, destroy, approval required) and assigns it to the Invoice template, declares one invoice a record (its content freezes),
and puts a legal hold **Case 2026-17** on the folder Finance / Invoices 2026. Alice, a clerk, can still see the held invoices but cannot delete them.

Automated version: `pnpm demo:verify 14` runs the cross-tenant probe, `pnpm test:isolation`, and `tools/demo/phase14-probe.mjs` (every API step below, with its own folder, invoices, schedule and hold, cleaned up afterwards;
the one declared record stays because a record is permanent). The browser script is `apps/web/e2e/demo/phase14.demo.ts` (run by `pnpm demo:verify 14`; it first runs `tools/demo/phase14-invoice.mjs`, which creates a fresh run-stamped active invoice `INV-7nnnnn`, because declaring a record is permanent;
schedule code and hold name carry a run stamp, and the hold is released at the end). The same journey runs on the mock build in `apps/web/e2e/phase14.spec.ts`.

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
| `rita` | system role **Records manager** (`records.manage`, `records.legal_hold`), and a viewer entry on **Finance** (so Browse and the hold's folder picker reach Invoices 2026) |
| Folder **Finance / Invoices 2026** | the folder of the earlier phases (it already holds about 100 invoices: ACME INV-4471, the Phase 5 and Phase 12 invoices), now with the ACL of Finance plus `rita` as owner (the preset that includes `manageRecords`) and `alice` as editor |
| Invoices **INV-2601 to INV-2604** | `invoice INV-2601.pdf` ... generated like the Phase 12 fixture (850,00), filed in that folder, classified **Invoice**, and **Active**: the invoice approval that starts on filing is approved by alice (a document in a workflow cannot be declared, and a cancelled run would leave it Filed) |

Not created on purpose: the schedule INV-7Y and the hold "Case 2026-17". Sign in at http://acme.localhost:8080 as `rita` / `demo` (records manager), `alice` / `demo` (clerk) or `admin` / `demo`.

## Steps

1. **Retention schedule and impact.** As `rita` (the nav has a **Records** section with **Retention** and **Legal holds**): **Retention -> New schedule**: code `INV-7Y`, retention starts at "Creation", 7 years, "Destroy", "Approval required before disposition" -> **Create schedule**.
   Then **Assign** on its row: choose **Template** -> **Invoice**. Expected: the impact preview says "Affects about N documents" (every Invoice-classified document of the tenant, about 100 on the seeded stack), with how many change schedule, keep a nearer assignment or are already on it, and a sample, before you press **Assign**.
   API: `POST /api/v1/retention-schedules`; `POST /api/v1/retention-schedules/{id}/impact` `{targetType: "template", targetId}` -> `affected`, `sample[]`; `POST /api/v1/retention-schedules/{id}/assignments`.
2. **Records tab and declare.** Browse -> Finance -> Invoices 2026 -> open an invoice (the folder is long: scroll, or sort by Name, to `invoice INV-2601.pdf`) -> **Records** tab. Expected: schedule INV-7Y, "Schedule from: Template Invoice", "Disposition due" exactly 7 years after the creation date (same day and time; checked through the API by the browser script). **Declare record** (the confirmation says it is permanent and freezes the content):
   the record pill and "Record: content frozen" appear; **Check out** and **Edit** (Metadata tab) stay visible but disabled with that text, as do Rename, Move, Delete and Restore version. The Records tab lists every unavailable action with its reason. The API refuses the same actions with `409 RECORD_FROZEN` (check-out, check-in, new version, restore version, rename, move, metadata, tags, links, redaction, delete).
   API: `GET /api/v1/documents/{id}/records`; `POST /api/v1/documents/{id}/declare-record`; `actions.<action>.reason.code` on the document.
3. **Legal hold.** **Legal holds -> New legal hold**: name `Case 2026-17`, scope: pick the folder **Finance / Invoices 2026** in the tree (also: saved searches, single documents) -> **Create hold**. Expected: the toast and the list show the held-items count (every document of the folder, about 105 on the seeded stack); **Documents** on its row opens the paged held list; **Reconcile now** re-materialises the scope.
   API: `POST /api/v1/legal-holds` `{name, scope: {folders: [{id}]}}` -> `itemCount`; `GET /api/v1/legal-holds/{id}/items`.
4. **Delete refused.** Sign in as `alice` and try to delete a held invoice. Expected: the "Legal hold" pill shows on every row of the folder (and in search results, Home and Trash), and with the invoice selected **Delete** is disabled with the visible text "Under legal hold: Case 2026-17" (document page: the same text in the banner and the disabled Delete in the more menu); the API answers `409 LEGAL_HOLD_ACTIVE` with `holds: [{id, name}]`. Release the hold as `rita` (**Release**, a reason is required): alice can delete again; the declared record stays frozen (`RECORD_FROZEN`).
   API: `DELETE /api/v1/documents/{id}` as alice; `POST /api/v1/legal-holds/{id}/release` `{reason}`.

## In French and Arabic

The screens, pills and reasons are translated: French uses **gel juridique** ("Sous gel juridique : Case 2026-17", pill "Gel juridique") and **Archive : contenu figé**;
Arabic uses **الحجز القانوني** ("تحت الحجز القانوني: Case 2026-17", pill "حجز قانوني") and **سجل: المحتوى مجمّد**, right to left (`apps/web/e2e/rtl.spec.ts`, phase14 sample).

## Behind the scenes

- A document filed or moved into a held folder is protected at once (the single-document routes evaluate folder and document scopes live); the held list and the pill follow within seconds (the `records` consumer) or at the next
  `holds.reconcile` (every 5 minutes). A document that leaves a held folder stays held until the release. The probe checks this on the real stack: a document filed after the hold is refused at once, is in the held items within seconds, and **Reconcile now** counts it.
- A new document filed into a folder with a schedule gets the schedule and its due date at once (the probe checks it too).
- Due dates are stored on the document (`disposition_due_at`) and recomputed when a schedule, an assignment, the folder or the template changes. `pnpm demo:clock +8y` moves "now"; Phase 15 lists what is due then.
- Not in Phase 14: disposition (Phase 15), `event` retention triggers (the clock never starts), undeclaring a record (not allowed), and a purge job (none exists yet).
