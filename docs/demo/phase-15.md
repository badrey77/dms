# Phase 15 demo: disposition, certificate of destruction, audit explorer

Rita, the records manager, moves the clock 8 years ahead, sees what is due (and what a legal hold excludes), proposes a destruction batch, approves it by typing its code,
and the worker destroys the content. The documents stay as stubs with a certificate of destruction; the garbage collector then frees the blobs. Audrey, the auditor, finds it all in the audit explorer, exports it and verifies the chain.

Automated version: `pnpm demo:verify 15` (cross-tenant probe, `pnpm test:isolation`, `tools/demo/phase15-probe.mjs`: every API step below on its own run-stamped folder, schedule (1 day) and hold; it moves the clock to +2d and **resets it at the end**).
API reference: [`docs/planning/phase15-interfaces.md`](../planning/phase15-interfaces.md).

## Run

```powershell
pnpm demo:phase15           # full reset and seed (Phase 14 + Phase 15 setup)
pnpm demo:phase15 --only    # only the Phase 15 setup, on a stack already seeded with Phase 14
```

`demo:phase15` (full) rebuilds the images and runs the migrations (`0036+`) with the `migrate` service; with `--only` on an older stack, recreate api and worker first (`docker compose -f infra/docker-compose.yml --profile app up -d api worker`).
`demo:phase15` runs `demo:phase14`, then as `rita`: creates schedule **INV-7Y** (7 years from creation, destroy, approval required) on the Invoice template, and the hold **Case 2026-17** on two invoices (INV-2603, INV-2604) of Finance / Invoices 2026.
The clock is **not** moved. Users (password `demo`): `rita` (records manager), `audrey` (auditor), `alice`, `admin`.

## Steps

1. **Due.** `pnpm demo:clock +8y`. As rita: **Records -> Retention due**. Expected: the summary reads "102 due, 100 eligible, 2 under legal hold" (every invoice of the seeded stack: ACME INV-4471, the Acme SA INV-5xxx bulk invoices of Finance / Invoices 2026, ...), each with schedule INV-7Y, start date and due date; INV-2603 and INV-2604 show the "Legal hold" pill and the state "Under legal hold: Case 2026-17". **Create batch from all eligible** (or select rows -> **Create disposition batch**; held rows you selected are reported as skipped). **Run sweep (dry run)** reports 100 eligible, 2 held.
   API: `GET /api/v1/retention/due`; `POST /api/v1/retention/sweep {dryRun:true}`; `POST /api/v1/dispositions`.
2. **Approve by typing.** Open the batch (**Records -> Disposition**, code `DB-XXXXXX`, status "Pending approval"): **Approve** stays disabled until you type the batch code (the API refuses a wrong text with 422). Approve: the worker runs it (approved, executing, done; the 100 invoices take a few seconds), the log lists who and when, and each document of the batch links to its stub.
   API: `POST /api/v1/dispositions/{id}/approve {confirm}`; `GET /api/v1/dispositions/{id}`.
3. **Disposed document.** Open a destroyed invoice (e.g. ACME INV-4471, from Browse or from the batch): pill "Disposed", every action disabled with "Disposed: content destroyed", the stub (name, folder, schedule INV-7Y, destroyed on, batch, approved by, destroyed versions and pages, certificate number) and **Certificate of destruction** (PDF). The Versions tab says the versions were destroyed with the content. It is gone from search.
   Then `pnpm demo:gc --grace=0`: it reports deleted blobs (rows and MinIO objects; about 400 on the seeded stack: originals, renditions, thumbnails), skipped-shared (still referenced by a live document) and skipped-held (of those, used by a document under legal hold: the held invoices' blobs survive).
   API: `GET /api/v1/documents/{id}/disposition`, `.../disposition-certificate`; dev route `POST /api/v1/dev/gc {graceHours}`.
4. **Release the hold, sweep again.** **Records -> Legal holds** -> "Case 2026-17" -> **Release** (with a reason). Back in **Retention due**, **Run sweep (dry run)**: INV-2603 and INV-2604 are now eligible (2 due, 2 eligible, 0 under legal hold).
   API: `POST /api/v1/legal-holds/{id}/release {reason}`; `POST /api/v1/retention/sweep {dryRun:true}`.
5. **Audit.** As audrey: **Audit** (Admin section) -> filter actor `rita`, action `document.disposed` (the disposals are recorded under the approver), open an event (drawer with the JSON); **Export CSV** (the file downloads when the job is done; its rows are exactly the filtered events, 100 on the seeded stack); **Verify chain** says "The audit chain is intact". Audit times are real time, not the shifted demo clock.
   Browser script: `apps/web/e2e/demo/phase15.demo.ts` (own run-stamped data via `tools/demo/phase15-fixture.mjs`, clock at +2d, reset at the end).
   API: `GET /api/v1/audit`, `GET /api/v1/audit/export`, `GET /api/v1/audit/verify`.

Reset the clock afterwards: `pnpm demo:clock reset`. Disposals are permanent: to run the demo again from the start, reseed with `pnpm demo:phase15`.

Known limits: the certificate PDF uses a Latin-1 font, so non-Latin characters of a document name (Arabic) are printed as `?` (the PDF still renders). Running `pnpm demo:verify 15` leaves its run-stamped folders (Probe15 / Demo15) and their stubs under Finance / Invoices 2026; it releases its holds and trashes the invoices they kept.
