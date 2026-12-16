# Phase 6 demo: annotations

Highlights, sticky notes, stamps and rectangles on a document version, redaction marks (pending; the burn-in comes
in a later release), a version compare with the metadata each version had, and bulk move/trash from the selection
bar. Annotations never touch the file. The demo runs in **acme** (password `demo` for every user).

Automated version: `pnpm demo:verify 6` runs, against the seeded stack, the cross-tenant probe, `pnpm test:isolation`
(every OpenAPI operation must answer 404 across tenants, plus an **annotations** module: globex cannot read, create,
change or delete acme's annotations, cannot read an acme operation, and a globex operation naming acme documents
fails every item with NOT_FOUND), the Phase 6 API probes (`tools/demo/phase6-probe.mjs`), then the browser script
`apps/web/e2e/demo/phase6.demo.ts` (steps 1 to 5 in headless Chromium, with axe checks). The probes annotate a
throw-away document and trash the throw-away documents of the bulk step; the seeded "ACME INV-4471" is only read. The
browser script is re-runnable: it first deletes the annotations it may have left on INV-4471 and moves the documents
of an earlier run back from **Archive 2026** to **To file**; step 5 ends by moving the 3 documents back.

API reference for this phase: [`docs/planning/phase6-interfaces.md`](../planning/phase6-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase6
```

`demo:phase6` runs `demo:phase5` (the stack, users, groups, Finance/HR trees, "ACME INV-4471" with v1 and v2, the
search index), then, through the API:

| What | Where | Why |
|---|---|---|
| **ACME INV-4471** has v1 and v2; its page text contains "Total" and the IBAN `FR76 3000 6000 0112 3456 7890 189` (the script waits for the text layer) | Finance / Invoices 2026 | steps 1, 3, 4 |
| alice holds **annotate** and **redact** on it (Finance Owner; an Editor entry is added on the document when she does not) | — | steps 1, 3 |
| stamps **APPROVED**, **REJECTED**, **PAID**, **CONFIDENTIAL** (seeded with the tenant; created through the admin API for older tenants) | tenant | step 1 |
| folder **Archive 2026** (the move target) and folder **To file** with at least 3 documents alice can move | Finance | step 5 |

## Steps

1. Sign in as **alice** and open **ACME INV-4471**. In the Text view select "Total" and choose **Highlight
   selection**. Add a sticky note "check VAT". Add the stamp **APPROVED**.
2. Open the **Annotations** tab and focus each item with the keyboard. Edit the note, delete the stamp. Toggle
   **Show: notes** off and on.
3. Pick the **Redact** tool and draw a box over the IBAN. Expected: a hatched "pending" mark, and the panel says
   "Redactions are applied in a later release".
4. **Versions > Compare v1 and v2**. Expected: side-by-side pages with synced scrolling (and the metadata each
   version had, from `GET /documents/{id}/versions/{n}/metadata`: template, tags and field values, labelled with
   the `fieldLabels` of that version's template; rows that differ are flagged).
5. In Browse, open **Finance / To file**, select 3 documents, **Move to...** and pick **Archive 2026**. Expected: one
   progress toast, then all 3 move; a per-item result lists any failure.

## Rules worth knowing (what the probes check)

- Reading annotations needs `readContent`; creating needs `annotate`; **redaction marks need `redact`** and are stored
  `pending` with a reason code (`pii`, `financial`, `health`, `legal`, `confidential`, `other`).
- Only the author or a holder of `manageAcl` on the document edits or deletes an annotation (and still needs
  `annotate`, or `redact` for a redaction mark). bob, a Viewer of INV-4471, reads the annotations and gets 403 on
  every write.
- Writes only target the **current** version (409 `VERSION_NOT_CURRENT` otherwise); a new version starts without
  annotations, older versions stay readable with `?version=n`.
- A bulk operation runs each item through the single move/trash rules (rights, checked-out documents, legal hold),
  so one failure never stops the others: the operation ends `done`, `partial` or `failed`. Only the requester can read
  it (404 for everyone else, including administrators).

## Known limits

- **Highlights cannot be nudged or resized.** A highlight is one rectangle per text line (`geometry.rects`); a geometry
  PATCH replaces the whole geometry, so the UI only moves and resizes notes, stamps, rectangles and redaction marks.
  Changing only the payload or colour (editing a note, recolouring) never touches the geometry.
- **Bulk operations take documents only.** `POST /operations` is used when the selection holds two or more documents
  and nothing else; a selection with a folder in it (or a single item) goes through the single-item move/trash calls,
  one by one, as before Phase 6.
- The version metadata is **rebuilt from the audit history**: changes made before audit existed for a document are not
  undone (`reconstructed: true`, shown as a note under the compare table).
