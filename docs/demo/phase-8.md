# Phase 8 demo: OCR, conversion and live imports

Scanned documents become searchable text (English and Arabic script), Office files get a PDF rendition while the original is
kept, big uploads resume, imports show their stages live, and a failed OCR is retried from the stage that failed.

Automated version: `pnpm demo:verify 8` runs the cross-tenant probe, `pnpm test:isolation`, then the API probe
`tools/demo/phase8-probe.mjs` (realtime stream through the edge, English scan, `memo.docx`, Arabic scan with diacritics and
another alef form, language settings, break/fix sidecar and retry from `ocr`; each run uploads fresh copies into Finance),
then the browser script `apps/web/e2e/demo/phase8.demo.ts` (steps 1, 2, 3, 4, 6 and 7; re-runnable, run-stamped file names, it repairs OCR in `afterAll`). Step 5 (the network drop) is by hand.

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
2. Open **My imports**. Expected: each job shows its stages live (scan, register, normalize, cleanup, ocr, ...) without
   reloading. Behind it, `GET /api/v1/me/stream` is a server-sent event stream (`ingest.updated`, `document.changed`,
   `folder.changed`); only the submitter and pipeline admins see an import.
3. Open the scanned contract and choose the **Text** view. Expected: the OCR text with its confidence. Search a phrase from it
   (for example `Northwind Logistics`). Expected: found.
4. Open `memo.docx`. Expected: rendered pages (the PDF rendition), and the original downloads as `.docx`.
5. Start uploading `big-1gb.pdf`, turn Wi-Fi off for 10 s and back on. Expected: the upload resumes.
6. Run `pnpm demo:break-sidecar`, upload a scan, wait about a minute, then run `pnpm demo:fix-sidecar`. In **Admin -> Pipeline** the
   job is failed at `ocr`. Choose **Retry from ocr**. Expected: it completes without running normalize again.
7. Upload `scan-arabic-letter.tif` with the OCR language **Auto** (or **Arabic**). Expected: the Text view shows the Arabic text right
   to left with its confidence. Search `عرض أسعار`, then `أَسْعَار` (with diacritics), then `اسعار` (another alef form).
   Expected: found each time, with a right-to-left snippet that shows the document's own text.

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

* OCR quality depends on the scan: Tesseract can skip a short isolated line.
* The stream is not replayed: after a reconnect the client refetches (`resync`). The server ends each stream after 15 minutes.
* The stored OCR language settings apply to new imports; existing pages are not re-OCR'd.
* Folder-level OCR language has no inheritance display yet: `Folder.ocrLanguage` shows the folder's own value only.
