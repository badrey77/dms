# Phase 11 demo: redaction

A HR letter holds a fake social security number and a fake IBAN. Alice finds them, marks them and applies the redaction; Bob, a Reader without the
right to see unredacted content, then never gets them: not in the document, the page images, the text, the search or the snippets.

Automated version: `pnpm demo:verify 11` runs the cross-tenant probe, `pnpm test:isolation` and `tools/demo/phase11-probe.mjs` (every API step below,
with the leak checks). The probe uploads its own copy of the letter on each run, so it is re-runnable. Its leak checks run against the real imaging
sidecar: the PDF bob gets is inflated stream by stream and must hold no secret, no font, no text operator, no Info/XMP metadata, annotation or
attachment (the same inspection of alice's original finds the secrets, as a control); bob's download, `normalized_pdf`, `redacted_pdf`, page text,
page images, thumbnail, search results, snippets and find-text are checked too, and `?version=1&redacted=false` still gives him the redacted copy.

API reference: [`docs/planning/phase11-interfaces.md`](../planning/phase11-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase11           # full reset and seed
pnpm demo:phase11 --only    # only the Phase 11 setup, on a stack already seeded with Phase 10
```

`demo:phase11` runs `demo:phase10`, then creates the folder **HR** (alice Owner, bob Reader: read and download, no *view unredacted*) and ingests
**HR letter** (`tools/demo/fixtures/hr-letter.pdf`, 2 pages; regenerate with `pnpm demo:fixtures:phase11`). Page 1 holds the fake SSN `123-45-6789`
and the fake IBAN `FR7630006000011234567890189`. The **HR** folder is the one of the earlier phases (its ACL is replaced by this setup).

## Steps

1. **Find and mark.** As `alice` / `demo`, open **HR / HR letter**. In the viewer toolbar press **Find & redact…**, type `123-45-6789`, **Search**:
   the matches are listed with their page. **Select all**, **Mark 1 match** (reason: Personal data). Then choose the **Redact** tool and drag a box over
   the IBAN (reason: Financial). The toolbar shows **Apply redactions (2)**; the marks are hatched and pending.
   API: `GET /api/v1/documents/{id}/versions/1/text/find?q=123-45-6789`, then `POST .../annotations` with `type: redaction`.
2. **Apply.** Press **Apply redactions (2)**. The dialog states the count and that the redaction is permanent for people without *view unredacted*; the
   **Reason** is required (`GDPR`). **Apply 2 redactions**: a progress banner ("Redaction in progress (r1)") shows while the redacted copy is produced
   (realtime, with a 2.5 s poll as fallback); then the viewer switches to the copy and the switcher reads **Original | Redacted r1**. The marks are now
   solid and read-only (**Applied**). API: `POST .../versions/1/redactions/apply` returns 202; `GET .../redactions` shows revision 1 completed.
3. **Bob's view.** In a private window sign in as `bob` / `demo` and open the same document: only the redacted copy is shown (label **Redacted r1**,
   black boxes, no switcher, no Redact tools); the Text view has no SSN or IBAN. Download gives `HR letter-redacted.pdf`.
   `.../content?original=true` answers 403 (audited). Right after the apply request, before the copy exists, Bob sees **Redaction in progress** (the API
   answers 409 `REDACTION_PENDING`; the viewer shows this state instead of an error and offers **Check again**).
4. **Search.** As `bob`, search `123-45-6789` and the IBAN: no result. Search `Welcome`: the letter is found, snippets show no secret. As `alice` the SSN finds the letter.
5. **Original.** As `alice`, switch between **Original** and **Redacted r1** in the switcher: pages, thumbnails, the Text view and **Download** follow the
   copy on screen.
6. **Revision 2.** As alice find `Jane Doe` (Find & redact marks `Employee: Jane Doe`; `Dear Jane` on the next line is a separate word and stays), apply again: the switcher reads **Original | Redacted r2** and r2 replaces r1 for Bob; r1 is kept.
   If a run fails, a banner says so and the marks stay pending: apply again.

Automated browser version: `pnpm demo:verify 11` runs `apps/web/e2e/demo/phase11.demo.ts` after the probe. It uploads its own run-stamped copy of the letter
(`HR letter <run>.pdf`) into **HR** on every run, so it always produces revision r1 and can be repeated; the seeded **HR letter** is left for manual use.
It covers steps 1 to 4; steps 5 and 6 (switching, revision 2) are covered by the probe on the API.

Then `pnpm demo:down` when finished.
