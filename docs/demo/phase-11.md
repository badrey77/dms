# Phase 11 demo: redaction

A HR letter holds a fake social security number and a fake IBAN. Alice finds them, marks them and applies the redaction; Bob, a Reader without the
right to see unredacted content, then never gets them: not in the document, the page images, the text, the search or the snippets.

Automated version: `pnpm demo:verify 11` runs the cross-tenant probe, `pnpm test:isolation` and `tools/demo/phase11-probe.mjs` (every API step below,
with the leak checks). The probe uploads its own copy of the letter on each run, so it is re-runnable.

API reference: [`docs/planning/phase11-interfaces.md`](../planning/phase11-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase11           # full reset and seed
pnpm demo:phase11 --only    # only the Phase 11 setup, on a stack already seeded with Phase 10
```

`demo:phase11` runs `demo:phase10`, then creates the folder **HR** (alice Owner, bob Reader: read and download, no *view unredacted*) and ingests
**HR letter** (`tools/demo/fixtures/hr-letter.pdf`, 2 pages; regenerate with `pnpm demo:fixtures:phase11`). Page 1 holds the fake SSN `123-45-6789`
and the fake IBAN `FR7630006000011234567890189`.

## Steps

1. **Find and mark.** As `alice` / `demo`, open **HR / HR letter**. Search the document for `123-45-6789` (find and redact): the matches become redaction
   marks. Do the same for the IBAN. API: `GET /api/v1/documents/{id}/versions/1/text/find?q=123-45-6789`, then `POST .../annotations` with `type: redaction`.
2. **Apply.** Apply the redactions with the reason `GDPR request`. A progress state shows while the redacted copy is produced; then the marks turn to
   **applied** and cannot be edited. API: `POST .../versions/1/redactions/apply` returns 202; `GET .../redactions` shows `Redacted r1` completed.
3. **Bob's view.** In a private window sign in as `bob` / `demo` and open the same document: only the redacted copy is available (black boxes, no
   text under them). Download gives `HR letter-redacted.pdf`. Right after the request, before the copy exists, Bob gets "redaction pending" (409).
4. **Search.** As `bob`, search `123-45-6789`, the IBAN: no result. Search `Welcome`: the letter is found, snippets show no secret. As `alice` the SSN finds the letter.
5. **Original.** As `alice`, switch between **Original** and **Redacted r1** in the viewer; Bob's `?original=true` requests get 403 (audited).
6. **Revision 2.** As alice mark `Jane Doe`, apply again: **Redacted r2** replaces r1 for Bob; r1 is kept.

Then `pnpm demo:down` when finished.
