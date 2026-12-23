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

Migration `0036` runs with the `migrate` service; recreate api and worker once (`docker compose -f infra/docker-compose.yml --profile app up -d api worker`).
`demo:phase15` runs `demo:phase14`, then as `rita`: creates schedule **INV-7Y** (7 years from creation, destroy, approval required) on the Invoice template, and the hold **Case 2026-17** on two invoices (INV-2603, INV-2604) of Finance / Invoices 2026.
The clock is **not** moved. Users (password `demo`): `rita` (records manager), `audrey` (auditor), `alice`, `admin`.

## Steps

1. **Due.** `pnpm demo:clock +8y`. As rita: **Records -> Retention due**. Expected: the invoices of the seeded stack, each with schedule INV-7Y, trigger and due date; INV-2603 and INV-2604 are listed as excluded ("Legal hold: Case 2026-17"). Select the others -> **Create disposition batch** (or **Create batch from all eligible**; held rows you selected are reported as skipped). **Run sweep (dry run)** shows the same exclusions.
   API: `GET /api/v1/retention/due`; `POST /api/v1/retention/sweep {dryRun:true}`; `POST /api/v1/dispositions`.
2. **Approve by typing.** Open the batch (**Records -> Disposition**, code `DB-XXXXXX`, status "Pending approval"): **Approve** asks you to type the batch code; a wrong text is refused (422). Approve: the worker runs it (approved, executing, done), the log lists who and when.
   API: `POST /api/v1/dispositions/{id}/approve {confirm}`; `GET /api/v1/dispositions/{id}`.
3. **Disposed document.** Open a destroyed invoice from Browse: pill "Disposed", every action disabled with "Disposed: content destroyed", the stub (name, schedule, date, batch) and **Certificate of destruction** (PDF). It is gone from search.
   API: `GET /api/v1/documents/{id}/disposition`, `.../disposition-certificate`.
4. **GC.** `pnpm demo:gc --grace=0` reports deleted / skipped-shared / skipped-held (the held invoices' blobs survive).
5. **Audit.** As audrey: **Audit** (Admin section) -> filter actor `rita`, action `document.disposed`, open an event (drawer with the JSON); **Export CSV** (the file downloads when the job is done); **Verify chain** says "The audit chain is intact".
   Browser script: `apps/web/e2e/demo/phase15.demo.ts` (own run-stamped data via `tools/demo/phase15-fixture.mjs`, clock at +2d, reset at the end).
   API: `GET /api/v1/audit`, `GET /api/v1/audit/export`, `GET /api/v1/audit/verify`.

Reset the clock afterwards: `pnpm demo:clock reset`.
