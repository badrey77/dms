# Phase 3 demo: better reading

A viewer good enough for daily use (pdf.js pages, text view, find, download), restore of an old version as a new
one, and personal conveniences (Home with recent and checked-out documents, preferences). The demo runs in **acme**
as **alice** (password `demo`).

Automated version: `pnpm demo:verify 3` runs, against the seeded stack, the cross-tenant probe,
`pnpm test:isolation`, the Phase 3 API probes (`tools/demo/phase3-probe.mjs`), then the browser script
`apps/web/e2e/demo/phase3.demo.ts` (headless Chromium, steps 2–7 below). The probes leave the seeded documents
untouched: they restore, view and trash a throw-away `_probe-….pdf` document as maria, reset maria's density, and
read the Annual report's text (14 "revenue" hits) and PDF ranges. The browser script restores `ACME INV-4471`
(v3; v4 on a second run), checks it out and back in, and sets alice's density to Compact and back, so run
`pnpm demo:phase3` again before a manual walkthrough.

Measured on the integration machine (Windows 11, Docker Desktop/WSL 2, headless Chromium): page 1 of the Annual
report in **0.38 s** (navigation included), scrolling to page 100 with a p95 frame gap of **23 ms** and at most 4
pages in the DOM, Find "revenue" → **"1 of 14"** in **1.4 s** (the 120 page texts load once, then every search is
instant).

## Run

```powershell
pnpm i
pnpm demo:phase3
```

`demo:phase3` runs `demo:phase2` (Phase 0 stack: reset, build, start, migrate, provision acme and globex; then the
Phase 2 users, groups, Finance/HR trees, ACLs and documents), and then, as alice, through the API:

| Document | Where | What |
|---|---|---|
| **Annual report** | Finance | `tools/demo/fixtures/annual-report-120p.pdf`: 120 pages of text in ten chapters. "revenue" occurs **14 times on 12 pages** (pages 1, 4, 9, 17, 28, 42, 57, 73, 88, 100, 112, 119; twice on pages 1 and 119) |
| **ACME INV-4471** | Finance / Invoices 2026 | `invoice-acme.pdf` renamed; **v1** = total 1,240.00 EUR, **v2** = `invoice-acme-v2.pdf` (total 1,420.00 EUR) checked in by alice with the comment "Corrected total (support plan line)" |

The fixture is written by `node tools/demo/fixtures/generate.mjs` (deterministic, no dependency; committed). The
script prints both document URLs. `pnpm demo:phase3 --no-reset` keeps the data and skips what already exists.

## Checklist (MASTER_PLAN Phase 3 demo script)

1. `pnpm demo:phase3`; log in as **alice**.
2. Open **Annual report** (120 pages). Expected: page 1 shows in under 1.5 s; scrolling to page 100 stays smooth
   (pages render with pdf.js as they come into view; the thumbnail rail fills in once the PDF is open).
3. Switch the view to **Text**. Expected: selectable text. Choose **Both** and type "revenue" in Find. Expected:
   "Searching…" while the page texts load, then "1 of 14", hits highlighted on the page and in the text; Enter
   moves to the next hit ("2 of 14"), Shift+Enter back. The text on the page is selectable too (invisible word
   layer over the canvas).
4. **Download ▾ → Original**. Expected: the PDF downloads, and the Activity tab shows "Downloaded" at the top
   (the views of steps 2–3 show as one "Viewed": views are deduplicated).
5. On **ACME INV-4471** open the **Versions** tab, select **v1** (banner "Viewing v1, not current"), choose
   **Restore as new version (v1)**, confirm **Restore as v3**. Expected: **v3** becomes current, tagged "restored"
   with the comment "Restored from v1"; its content and text are the v1 invoice (total 1,240.00 EUR on the last
   page; page 1 is the same in every version). v1 and v2 are unchanged. Activity shows "Version restored".
6. Check out a document (for example ACME INV-4471), then go **Home**. Expected: "Recently viewed" lists the
   documents opened above, most recent first, and "Checked out by me" lists the checked-out document.
7. Avatar → **Preferences → Density: Compact**. Expected: rows shrink app-wide without a reload; the setting
   persists after logout and login.

## What is behind each step (API)

| Step | Endpoint | Notes |
|---|---|---|
| 2 | `GET /documents/{id}/renditions/normalized_pdf` (pdf.js, `Range` → 206; for a PDF the original, for an image its converted PDF), `GET …/pages/{n}?size=thumb` (rail) | PIPE (T3.22–T3.23). Pages past 3 are rendered on first request (single-flight). Every view updates alice's recent documents |
| 3 | `GET …/pages/{n}/text` (one per page; Find loads all 120) | PIPE (T3.21, T3.23): text layer extracted at ingest; word boxes are fractions of the displayed page |
| 4 | `GET /documents/{id}/content?disposition=attachment` | audited `document.downloaded`; counts as a view for "Recently viewed" |
| 5 | `POST /documents/{id}/versions/1/restore` (If-Match) → 201 `Document` | v3 points at v1's blob; pages and renditions are copied; audited `document.version_restored`; event `document.version_created` (`source: restore`). Checked out by someone else → 409 "checked out by …" |
| 6 | `GET /me/recent-documents`, `GET /documents?checkedOutBy=me` | filtered by alice's current rights; trashed documents are left out |
| 7 | `PATCH /me/preferences {density: "compact"}`, `GET /me` (`preferences`) | stored per user and tenant; audited `user.preferences_updated` |

Contract: [docs/planning/phase3-interfaces.md](../planning/phase3-interfaces.md).

## Also worth showing

- **Restore while someone else has it checked out.** As admin, check out ACME INV-4471; as alice, try "Restore as
  new version" → refused with "Checked out by" and the admin's name. Admin cancels the checkout → the restore works.
- **Recent documents follow rights.** As admin, remove alice's group from Finance's permissions → the Annual report
  disappears from alice's "Recently viewed" (the history row stays; it shows again when access comes back).
- **Performance smoke** (developer machine, not the demo stack): `pnpm perf:smoke` seeds 110,000 documents in a
  Testcontainers Postgres and prints p50/p95 for folder children (target p95 < 200 ms) and `GET /documents/{id}`
  (target p95 < 100 ms).

## Troubleshooting

- **Annual report missing**: the ingest of the 120-page PDF takes longer than the small invoices (normalize renders
  the first pages eagerly). `docker compose -f infra/docker-compose.yml --profile app logs --tail 100 worker`, then
  `pnpm demo:phase3 --no-reset`.
- **Thumbnails or pages answer 500 "imaging UNREACHABLE"**: the imaging sidecar restarted a worker. Since the
  integration fix it serializes pdfium per worker process; check `docker compose -f infra/docker-compose.yml
  --profile app logs --tail 50 imaging` for "Child process died" and rebuild the image (`pnpm demo:phase3`).
- **Check-in of v2 fails on the presigned PUT**: the upload URL points at MinIO on `http://localhost:9000`
  (`S3_PUBLIC_ENDPOINT`); make sure port 9000 is free and the `minio` container is healthy.
