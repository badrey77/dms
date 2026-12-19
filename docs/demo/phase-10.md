# Phase 10 demo: bulk import and capture sources

Import 200 documents from a manifest, drop a scanned batch into a watched folder (separator sheets split it) and receive a mail with two
attachments, each becoming a document.

Automated version: `pnpm demo:verify 10` runs the cross-tenant probe, `pnpm test:isolation` and `tools/demo/phase10-probe.mjs` (every API step
below), then the browser script `apps/web/e2e/demo/phase10.demo.ts` (steps 1 to 5). Both are re-runnable: the browser script imports into a
run-stamped subfolder (**Finance / Bulk import / Run …**) and both stamp the invoice numbers, the scan name and the mail subject. Without the
stamp a second import of the same manifest would be held in review as a possible duplicate (same vendor and invoice number, Phase 9).

**Do the browser steps on a fresh `pnpm demo:phase10`** (not right after `demo:verify 10`): the steps below use the fixture as is.

API reference: [`docs/planning/phase10-interfaces.md`](../planning/phase10-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase10           # full reset and seed
pnpm demo:phase10 --only    # only the Phase 10 setup, on a stack already seeded with Phase 9
```

`demo:phase10` runs `demo:phase9`, then creates **Finance / Bulk import** and **Finance / Inbox** and two capture sources of acme: **Scanner 1**
(watched folder `tools/demo/inbox/scanner1`, mounted at `/inbox/scanner1` in the worker, polled every 10 s) and **Demo mailbox** (GreenMail,
IMAP `greenmail:3143`, user `demo`). The stack now includes GreenMail and the worker mount. Re-apply the MinIO policy (`infra/minio/dms-app-policy.json`)
on an existing stack for the S3 inbox listing.

Fixtures (`tools/demo/fixtures/`, regenerate with `pnpm demo:fixtures:phase10`): `bulk/manifest.csv` (200 rows, row 57 has template `Invoce`),
`bulk/bulk.zip` (200 one-page PDFs), `inbox/batch-with-separators.pdf` (7 pages: contract A, separator, delivery note B, separator, report C).

## Steps

1. **Dry run and import (browser).** Sign in as `alice` / `demo`, open **Finance / Bulk import** and click **Upload**, then **Import with manifest**.
   Choose `tools/demo/fixtures/bulk/manifest.csv` as the manifest and `bulk.zip` as the files, then **Dry run**: the report lists
   `row 57: unknown template 'Invoce'` (one line per error, with its CSV line number) and **Import** stays disabled. Nothing is created.
   Fix the typo in the CSV (`Invoce` to `invoice`), choose it again, **Dry run** (all 200 rows valid) and **Import**. The **batch view**
   (`/uploads/batches/{id}`, also listed under **My imports** > **Bulk imports**) shows the progress bar and the counts by state moving from
   queued to completed (it refetches on the `batch.updated` event, and every 2 s as a fallback). 200 documents appear in
   **Finance / Bulk import**, each with template Invoice, its invoice number and vendor from the manifest. The import is all-or-nothing:
   a real run with any invalid row is refused (400) and creates nothing, which is why the dialog asks for a dry run first. The **Show** filter on the rows
   (**Rows with errors**) is empty when every row succeeded; a failed row shows its reason and a **Retry** button.
   API: `POST /api/v1/ingest/batches` with `dryRun=true`, then with an `Idempotency-Key`.
2. **Real run.** (Same as step 1; API view.) `GET /api/v1/ingest/batches/{id}` counts move from queued to completed;
   `GET .../rows?state=failed` is empty.
3. **Watched folder.** Copy `tools/demo/fixtures/inbox/batch-with-separators.pdf` into `tools/demo/inbox/scanner1/`. Within about 20 seconds the file
   moves to `scanner1/processed/` and **Finance / Inbox** holds three documents (`...-1.pdf`, `-2.pdf`, `-3.pdf`: 2, 1 and 2 pages; the separator
   sheets are gone). **Scanner 1** shows last poll ok and one ingested.
4. **Mailbox.** `pnpm demo:send-mail`. Within about 20 seconds **Finance / Inbox** holds the message (`.eml`, its body rendered as PDF) and its two
   attachments. The message itself is not auto-classified (its attachments are): the invoice attachment gets template Invoice with its number
   and vendor, the delivery note none. Open the message: the viewer shows the rendered body (headers, text, attachment names); in **Metadata**, the **Links** section lists the two
   attachments (`Attachment of`). Each `demo:send-mail` sends a new message (new Message-ID); the probe sends one message twice and checks that the replay creates nothing.
5. **Capture sources and platform.** As `admin` / `demo`, **Admin > Capture sources** lists **Scanner 1** and **Demo mailbox** with their kind,
   target folder, last poll (status, time, error) and counts; **Poll now** polls one at once, **New source** creates a folder, S3 prefix, IMAP or
   Microsoft 365 source (the password or client secret is write-only: it is never shown again, an empty field keeps it). Below, **Maintenance** shows the
   last garbage collection and scrub with **Run now**. As `operator` / `demo` in the platform console (`platform.localhost:8080`), **Volumes** shows
   used bytes, object count and capacity per volume and per workspace (the capacity is editable), and the last GC and scrub run per workspace.
   API: `GET /platform/v1/volumes/stats`, `GET /platform/v1/maintenance`, `POST /api/v1/admin/maintenance/gc/run`.

Then `pnpm demo:down` when finished.
