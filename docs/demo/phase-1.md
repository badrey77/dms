# Phase 1 demo: first document

A thin end-to-end slice through the real path: upload, ingest (`minimal` profile), viewer, versions, audit. Since
Phase 2 the root ACL is "everyone: Viewer, admin: Owner"; `demo:phase1` has the admin give alice and bob Editor on
the root (through the ACL API), so the steps below work unchanged. Authorization is enforced on every request. The demo runs in **acme**.

Automated version: `pnpm demo:verify 1` (the cross-tenant probe, extended to the Phase 1 tables, then steps 2–10 in
headless Chromium: `apps/web/e2e/demo/phase1.demo.ts`). Run it on a freshly reset stack: the script uses fixed names.

## Prerequisites

Same as [Phase 0](phase-0.md) (Docker Desktop with 8 GB, Node 22 + pnpm 9, free ports, Safari hosts entries).

## Run

```powershell
pnpm i
pnpm demo:phase1
```

`demo:phase1` runs the Phase 0 stack script (reset, build, start, migrate, provision **acme** and **globex** with
empty roots), then writes the fixture files to `tools/demo/fixtures/`:

| File | Content |
|---|---|
| `invoice-acme.pdf` | Invoice INV-4471, 3 pages, total 1,240.00 EUR |
| `invoice-acme-v2.pdf` | The corrected invoice, total 1,420.00 EUR (check-in step) |
| `scan-receipt.png` | A "scanned" receipt image |
| `eicar.pdf` | The EICAR antivirus test string. Not committed: it is written by `demo:phase1` and local antivirus software may delete it at once (then skip step 10) |

Nothing is uploaded: the demo uploads the files through the UI. `pnpm demo:phase1 --no-reset` keeps existing data.

## Script

1. Open http://acme.localhost:8080 and log in as `alice` / `demo`.
2. **Browse → Acme Corp (root) → New folder** "Finance", open it, then **New folder** "Invoices 2026".
   Expected: tree and breadcrumbs update; the URL is `/browse/<id>`; reload keeps the view.
3. In "Invoices 2026" click **Upload**, pick `invoice-acme.pdf` and `scan-receipt.png`, then confirm.
   Expected: two rows with a "Processing" badge, which within about 10 s show thumbnails and no badge.
4. Double-click `invoice-acme.pdf`. Expected: the viewer shows "Page 1 of 3". Zoom in, use **Next page** and the
   thumbnail rail.
5. Click **Check out**. Expected: banner "Checked out by you". In a private window, log in as `bob` and open the same
   document. Expected: "Checked out by Alice Martin", with edit actions disabled and showing that reason.
6. As alice: **Check in…**, choose `invoice-acme-v2.pdf`, comment "corrected total", confirm.
   Expected: "Processing new version…", then the header shows **v2** and the lock is gone.
7. **Versions** tab. Expected: v2 (yours, "corrected total") and v1. Click v1. Expected: banner "Viewing v1, not
   current" and the old pages.
8. **Activity** tab. Expected, newest first: viewed v1, checked in v2, checked out, viewed, created (uploaded). Each
   has actor and time.
9. Rename the document (**F2** in the grid) to "ACME INV-4471". Expected: saved. Renaming it at the same moment in
   bob's window shows "This item changed, reload?" (ETag, HTTP 412).
10. (Optional) Upload `eicar.pdf`. Expected: the upload dialog shows "Failed: malware detected" and no document
    appears.

## What is behind each step (API)

| Step | Calls |
|---|---|
| 2 | `POST /api/v1/folders` (CREATE on the parent, 409 `NAME_CONFLICT`), `GET /folders/{id}` (+ancestors, ETag) |
| 3 | `POST /uploads` → PUT → `POST /uploads/{id}/complete` → `POST /ingest` (Idempotency-Key); pipeline `scan → register → normalize → file`; `GET /folders/{id}/children` polled (status, processingStage) |
| 4 | `GET /documents/{id}`, `GET /documents/{id}/pages/{n}?size=view`, `GET …/thumbnail` (`document.viewed` audit, deduplicated) |
| 5 | `POST /documents/{id}/checkout` (200 lock, or 409 `DOCUMENT_LOCKED` with `lock.lockedBy`) |
| 6 | `POST /uploads…`, `POST /documents/{id}/checkin {uploadId, comment}` (Idempotency-Key + If-Match) → 202 + Location `/api/v1/ingest/{jobId}`; `register` creates v2 and releases the lock |
| 7 | `GET /documents/{id}/versions`, `GET …/pages/{n}?version=1` |
| 8 | `GET /documents/{id}/activity` |
| 9 | `PATCH /documents/{id}` with `If-Match: W/"<rowVersion>"` → 200, or 412 `VERSION_CONFLICT` |
| 10 | `scan` stage: ClamAV hit → quarantine, job `failed` (`MALWARE`), no document |
