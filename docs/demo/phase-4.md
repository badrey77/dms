# Phase 4 demo: metadata

Templates with typed fields (admin), metadata on documents with per-field validation and optimistic concurrency,
tags with autocomplete, links between documents, and a metadata history built from the audit trail. The demo runs
in **acme**: **admin** builds the template, **alice** fills it in (password `demo` for both).

Automated version: `pnpm demo:verify 4` runs, against the seeded stack, the cross-tenant probe,
`pnpm test:isolation` (every OpenAPI operation, including the 18 new ones, must answer 404 across tenants), the
Phase 4 API probes (`tools/demo/phase4-probe.mjs`), then the browser script `apps/web/e2e/demo/phase4.demo.ts`
(steps 1–5 as admin and alice, axe on every new screen). The probes use a throw-away template `_probe-…` and
document `_probe-….pdf` (maria, Finance) and delete both at the end. The **browser script does the walkthrough for
real**: it creates the "Invoice" template (or "Invoice <run id>" when one exists) and fills ACME INV-4471. To do the
steps by hand afterwards, run `pnpm demo:phase4` again first (it resets the data).

Last run on `phase-4`: cross-tenant probe all PASS; isolation 196 passed, 0 failed (1 known WARN: `POST /acls` from
globex is refused by validation before the lookup); 21/21 Phase 4 API checks; 6/6 browser steps.

API reference for this phase: [`docs/planning/phase4-interfaces.md`](../planning/phase4-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase4
```

`demo:phase4` runs `demo:phase3` (the Phase 0 stack, the Phase 2 users, groups, Finance/HR trees and ACLs, the
Phase 3 "Annual report" and "ACME INV-4471" v1/v2), then, through the API:

| What | Where | Why |
|---|---|---|
| **ACME INV-4471** readable and editable by alice | Finance / Invoices 2026 | steps 2–4 |
| **scan-receipt.png** readable by alice | HR / Contracts | link target in step 4 |
| tags **q3**, **paid**, **vendor-acme**; "Annual report" tagged q3 | tenant-wide | autocomplete in step 4 |

The **Invoice template is not created**: the admin builds it in step 1. `pnpm demo:phase4 --no-reset` keeps the
data (and says so when an Invoice template is already there from an earlier walkthrough).

## Checklist (MASTER_PLAN Phase 4 demo script)

1. As **admin**: **Admin → Templates → New template** "Invoice" with the fields
   - Invoice no — text, required, pattern `INV-\d+`
   - Vendor — text
   - Date — date, required
   - Amount — money (EUR)

   Keys are derived from the labels (`invoice_no`, `vendor`, `date`, `amount`). Move **Amount** above **Date** with the
   keyboard (field order is saved with the template; a stale page gets the conflict dialog). **Save**, then
   **Preview**: the form as users will see it.
2. As **alice**, open **ACME INV-4471 → Metadata**, choose **Template: Invoice** (fields empty, "Invoice no" and
   "Date" marked required), **Edit**. Type `4471` in Invoice no and save. Expected: the save is refused (HTTP 422
   `METADATA_INVALID`) and the error shows **inline under "Invoice no"** ("must match INV-\d+"), not as a toast. Fix it to
   `INV-4471`, set the date and amount 1,240.00 → **Save**. Expected: saved, read view shows the values.
3. Open the same document in a **second tab**, change the amount, save. Back in the first tab change something and
   save. Expected: **conflict dialog** (412 `VERSION_CONFLICT`: the metadata ETag changed) offering to reload; no data is
   silently overwritten. Renaming the document does not cause this conflict (metadata has its own version).
4. **Tags**: type `q` → suggestions start with **q3**; add **q4** ("Create tag “q4”": a new name, created when the
   set is saved) and **paid** (suggested). Tags are saved at once, by name, and do not touch the metadata ETag. **Links**:
   **Add link → scan-receipt.png**, type **related**. Expected: the link shows on INV-4471 (outgoing) and on
   scan-receipt.png (incoming). bob (hr only) opening scan-receipt.png does **not** see the link: the Finance end is
   hidden from him, and is left out rather than shown as "forbidden".
5. **Metadata → History**: one entry per change, newest first: **Link added** ("related: scan-receipt.png"), **Tags
   changed** (before → after sets), the amount change (before → after), the first save (Invoice no, Date, Amount from
   empty), and **Template changed** (none → Invoice), each with **who** and **when**. A link entry is only shown to
   users who can read the other document.

## What the probes check (`pnpm demo:verify 4`)

- seed: INV-4471 and scan-receipt.png readable by alice; tags q3/paid/vendor-acme; autocomplete `pa` → `paid` first
- templates: maria (no `admin.templates`) → 403; admin creates a 4-field template (201); reorder without If-Match →
  428, with it → Amount above Date
- metadata: choose template without If-Match → 428; `4471` → 422 with `errors[0] = {field: invoice_no, code: pattern}`;
  valid save → 200 (money normalized to `{amount, currency: EUR}`); second save with the old ETag → 412
- tags: `PUT /documents/{id}/tags` → q4 + paid
- links: target in HR (hidden from maria) → 404; link to INV-4471 → 201 and alice sees it incoming on INV-4471; bob
  gets 404 on the Finance document; delete → 204
- history: link removed / added, tags, metadata and template entries newest first; the link entry reads
  "related: ACME INV-4471"; amount 1250 → 1300 by maria

## Known gaps (by design for Phase 4)

- Metadata is not searchable yet: the `document.metadata_updated` / `document.template_changed` / `document.tags_changed`
  events are emitted for the Phase 5 indexer.
- Tag names are tenant-wide (anyone with `editMeta` on some document can create one); autocomplete shows no usage
  counts so it cannot reveal documents the user cannot read.
- Template `classification_rules` and `extraction_hints` are stored but unused until classification / extraction.
- The template editor locks key, type, long text, single / multiple and currency on every saved field (CORE allows these
  changes until a document holds a value); there is no "draft" status in the editor (templates are created active).
- The Activity tab shows only the link type for link changes (the other document may be hidden from its readers).
