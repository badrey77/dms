# Phase 8 demo: OCR, conversion and live imports

Scanned documents become searchable text (English and Arabic script), Office files get a PDF rendition while the original is
kept, big uploads resume, imports show their stages live, and a failed OCR is retried from the stage that failed.

Automated version: `pnpm demo:verify 8` runs the cross-tenant probe, `pnpm test:isolation`, then the API probe
`tools/demo/phase8-probe.mjs` (realtime stream through the edge, English scan, `memo.docx`, Arabic scan with diacritics and
another alef form, language settings, break/fix sidecar and retry from `ocr`; each run uploads fresh copies into Finance),
then the browser script `apps/web/e2e/demo/phase8.demo.ts` (steps 1 to 7; re-runnable, run-stamped file names, it repairs OCR in `afterAll`). Step 5 is simulated with Playwright's offline mode (the browser fires `offline`/`online`); the 1 GB upload is cancelled once it has resumed, so runs do not fill the bucket.

API reference: [`docs/planning/phase8-interfaces.md`](../planning/phase8-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase8
```

`demo:phase8` runs `demo:phase7` (the stack with the imaging sidecar (Tesseract `eng ara fas urd fra`) and Gotenberg, acme and
globex, users, documents), then checks both services answer, and generates `tools/demo/fixtures/big-1gb.pdf` (1,000,000,000
bytes, git-ignored; `--skip-big` skips it). Fixtures in `tools/demo/fixtures/`: `scan-contract-300dpi.tif`, `memo.docx`,
`scan-arabic-letter.tif`.

## Steps

1. Log in as `alice` / `demo` on http://acme.localhost:8080. Open **Finance**, drag `scan-contract-300dpi.tif` and `memo.docx` onto the Browse
   area. Expected: the upload drawer opens with the current folder as destination; the OCR language reads "Inherited" (pick another to override).
   Choose **Upload 2 files**. While files are being sent the drawer's button reads **Stop and close** (it cancels the transfers);
   once they are sent it reads **Close**, and the jobs go on without the drawer.
   Choose **Upload 2 files**. While files are being sent the drawer's button reads **Stop and close** (it cancels the transfers);
   once they are sent it reads **Close**, and the jobs go on without the drawer.
2. Open **My imports**. Expected: each job shows its stages live (scan, register, normalize, cleanup, ocr, ...) without
   reloading. Behind it, `GET /api/v1/me/stream` is a server-sent event stream (`ingest.updated`, `document.changed`,
   `folder.changed`); only the submitter and pipeline admins see an import.
3. Open the scanned contract and choose the **Text** view. Expected: the OCR text with its confidence. Search a phrase from it
   (for example `Northwind Logistics`). Expected: found.
4. Open `memo.docx`. Expected: rendered pages (the PDF rendition), and the original downloads as `.docx`.
5. Start uploading `big-1gb.pdf` (**Upload** > **Choose files…**), turn Wi-Fi off for 10 s and back on. Expected: the drawer says
   "You are offline", the file shows **Paused, N% sent**, then **Uploading** again from about N% (the 16 MB parts already sent are
   kept; one part in flight may be sent again), not from 0.
6. Run `pnpm demo:break-sidecar`, upload a scan, wait about a minute, then run `pnpm demo:fix-sidecar`. In **Admin -> Pipeline** the
   job is failed at `ocr`. Choose **Retry from ocr**. Expected: it completes without running normalize again.
7. Upload `scan-arabic-letter.tif` with the OCR language **Auto** (or **Arabic**). Expected: the Text view shows the Arabic text right
   to left with its confidence. Search `عرض أسعار`, then `أَسْعَار` (with diacritics), then `اسعار` (another alef form).
   Expected: found each time, with a right-to-left snippet that shows the document's own text (the `<mark>` sits on
   `أسعار` as printed, whatever was typed). On the demo letter: confidence about 90 %, 9 lines including the signature
   `المدير العام`, language `ara+eng` chosen by script detection. `التجاره` (teh marbuta typed as heh) is found too.

## OCR language

Resolution, first match wins: the upload option, the folder (nearest ancestor with a setting), the workspace default, the server
default (`auto`: script detection per page; Arabic script reads as `ara+eng`).

| Where | How |
|---|---|
| Upload | `ocrLanguage` on `POST /ingest` (JSON or multipart field) |
| Folder | `PATCH /api/v1/folders/{id}` `{"ocrLanguage": "ara"}` (EDIT_META, If-Match); `null` clears it |
| Workspace | `PATCH /api/v1/tenant` `{"ocrLanguage": "ara+eng"}` (`admin.tenant`) |

Values offered by the pickers: `auto`, `eng`, `ara`, `ara+eng`, `fra`, `fas`, `urd` (`OCR_LANGUAGE_CHOICES`).

## Arabic search

One normalization is applied when text is indexed and when a query is parsed (SQL `dms_fold`, mirrored by `foldSearchText`):
tashkeel and tatweel removed; alef with hamza or madda, and alef wasla, read as plain alef; alef maqsura as ya; teh marbuta as heh;
Arabic-Indic and Persian digits as ASCII. English and French behave as before. The stored page text and the snippets keep the
original characters.

## Known limits

* OCR quality depends on the scan. Tesseract's page layout can skip a short isolated line; right-to-left pages are read a
  second time as one block and that reading is kept when it finds more words at a similar confidence (cost: one more
  Tesseract pass per Arabic page). Left-to-right pages are read once.
* A page reload loses an upload in progress (resume covers network drops, not reloads).
* The French model (`fra`) is installed with `eng ara fas urd`; other languages answer `422 UNSUPPORTED_LANGUAGE`.
* The stream is not replayed: after a reconnect the client refetches (`resync`). The server ends each stream after 15 minutes.
* The stored OCR language settings apply to new imports; existing pages are not re-OCR'd.
* Folder-level OCR language has no inheritance display yet: `Folder.ocrLanguage` shows the folder's own value only.
