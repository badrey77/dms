# Phase 9 interfaces: auto-filing and review

CORE + PIPE stream (T9.01, T9.20 to T9.23, T9.90). The OpenAPI document (`packages/contracts/openapi.json`) and the generated client
are the source of truth for shapes; the Zod side is `packages/contracts/src/autofile.ts`, the pure logic is `@dms/domain/autofile`.

## 1. Pipeline

`full` profile: scan, register, normalize, cleanup, ocr, **classify**, **extract**, **validate**, file. Without rules and without a
manifest the three stages stay pass-through (`skipped`), so earlier behavior is unchanged.

* **classify** scores every active template that has `classificationRules` (plus source mapping) against the OCR pages. Output
  `{status: 'classified' | 'low' | 'none', templateId, confidence, source, candidates[]}`. `none` = no evidence at all, the document
  passes through untouched. `low` = evidence under the threshold, it goes to review. Evidence kinds combine as a noisy-or
  `1-(1-source)(1-barcode)(1-keyword)`; keyword confidence is matched weight over `target` (default 60% of the total weight).
* **extract** runs the template's field hints on the word boxes. Strategy order per field: manifest, barcode, anchor, zone, page regex
  (a regex applies to the anchor/zone text when there is one). RTL pages read to the left of an anchor. Arabic text is folded
  (tashkeel removed, alef/ya/heh folded, Arabic-Indic digits to ASCII) before matching; the stored value keeps the original text.
* **validate** types and checks the values (required, field validation, `minConfidence`, `duplicateKey`, lookup hook). Any reason
  creates a `review_item`, the job gets status `review`, the document status `review`. No reason: values are written (`source:
  'extraction'`, `confidence`, `bbox`) and the document continues to `file`.

Barcode decoding is not implemented (no sidecar support): barcode rules and hints are accepted and evaluated, but the evidence is always empty.

## 2. Template configuration (T9.01)

Sent on `POST/PATCH /templates` and the field routes; validated (`400 VALIDATION_FAILED` with `errors[{path, message}]`; unsafe or invalid
regexes are rejected); versioned by the template ETag; admin permission; audited.

```
classificationRules: { threshold=0.8, target?, keywords[{pattern, kind: 'keyword'|'regex', weight=1, pages?}],
                       sources[{folderId | origin, confidence}], barcodes[{pattern, confidence}] }
extractionHints:     { minConfidence=0.8, duplicateKey: fieldKey[] }                 (template level)
field.extractionHints: { manifestKey, barcode{pattern,group}, anchor{text, regex?, page?, position: 'right'|'below'|'rightOrBelow', maxWords},
                         zone{page,x,y,w,h}, regex{pattern, group, page}, confidence, dateOrder: 'dmy'|'mdy'|'ymd', currency }
```

Admin API: `GET /admin/classification/rules` (templates with rules), `POST /admin/classification/test {documentId, templateId?, extract=true}`
returns `{candidates, best, templateId, values}`; a dry run, nothing is written. Both need `admin.templates`.

Ingest manifest: `POST /ingest` accepts `manifest {templateKey?, values?, hold?}` (stored in the job options). Manifest values are
`source: 'manifest'`; `hold: true` sends the document to review with reason `MANUAL_HOLD`.

## 3. Review queue (T9.23, D-20)

Permission `review.process` (admin and indexer roles; implies `capture.review`) plus READ on the document through its ACL.
Everything else is 404 (also across tenants). All routes under `/api/v1/review-items`:

| Route | Purpose |
|---|---|
| `GET /` | queue, oldest first. Filters `status` (default `active` = open or claimed; `all`), `templateId`, `reason`, `folderId`, `claimed` (`me`, `unclaimed`, `others`), `limit`, `cursor`. `count` = the badge. Uses `review_item_queue_idx` (EXPLAIN checked in `pipe.int.test.ts`). |
| `GET /{id}` | item with `versionNo` (the version the values were read on; page images and page text take `?version=`), `reasons`, `classification{confidence,candidates}`, `proposed` by field key, `draft`, `claimedBy`, `leaseUntil`, `claimedByMe`, `rowVersion` |
| `POST /{id}/claim` | lease of 15 minutes (`REVIEW_LEASE_MINUTES`); renews your own; `409 REVIEW_CLAIMED` while another holds it. An expired lease counts as open |
| `POST /{id}/release` | give up the claim |
| `PUT /{id}` | save the draft `{templateId?, values{key:{value,bbox?}}}`; needs your claim (`409 REVIEW_NOT_CLAIMED`); optional `If-Match` = `rowVersion` |
| `POST /{id}/reclassify {templateId}` | extract again for another template, clears the draft. A template that is unknown or not active is `400 VALIDATION_FAILED` (`errors[0].path = 'templateId'`), as for `PUT /documents/{id}/template` |
| `POST /{id}/capture {fieldKey, page, x, y, w?, h?}` | click-to-capture, see section 5. A `fieldKey` that is not a field of the template is `400 VALIDATION_FAILED` (`path = 'fieldKey'`) |
| `POST /{id}/submit {templateId?, values?}` | body over draft over proposal, validated (`422 METADATA_INVALID` with the field list when required or invalid values remain); the job resumes at `validate` and files. Values saved with `source: 'review'`, confidence 1 |
| `POST /{id}/reject {reason}` | job cancelled, document `failed` (`REVIEW_REJECTED`), original kept |

Every action other than reads renews the lease and is audited (`review_item` resource). A closed item (`resolved`, `rejected`) answers 409 `REVIEW_CLOSED`.
Cancelling an ingest job rejects its open item.

Reason codes (`reasons[]` = `{code, field?, message?, confidence?, threshold?, templateKey?}`): `LOW_CLASSIFICATION`, `REQUIRED_MISSING`,
`LOW_CONFIDENCE`, `INVALID_VALUE`, `POSSIBLE_DUPLICATE`, `LOOKUP_FAILED`, `MANUAL_HOLD`. On resume only required and invalid values can reopen review.

## 4. Events

`review.updated` (outbox) with `kind` = `created | claimed | released | draft | reclassified | resolved | rejected`. SSE on `GET /me/stream`:
`review.updated {reviewItemId, documentId, kind, status}`, ids only, sent to holders of `review.process` who can READ the document.

## 5. What the UI needs

* **Word boxes and bbox**: `ValueBox = {page, x, y, w, h}`, all fractions 0..1 of the page as displayed (the same frame as the text layer and
  page images), origin top-left, unrotated. Draw an overlay by multiplying by the rendered page size. Page words: `GET /documents/{id}/pages/{n}/text`.
* **Click-to-capture**: send the click as `{page, x, y}` (a point: the word under it) or a dragged rectangle as `{x, y, w, h}` (the words inside, in
  reading order). The response `captured` is an `ExtractedValue` typed for the field (`null`: no word there), it is not stored; put it into the draft
  with `PUT /{id}` or pass it in `submit`.
* Queue badge: `count` of the list, refreshed on `review.updated`. Show the lease (`leaseUntil`, `claimedBy`) and renew by claiming again.
* Page operations (rotate, split, delete blank) are not part of this API: use the Phase 6 operations. Only reclassify and capture are provided.
* Rejected documents show as `failed` with reason `REVIEW_REJECTED`.

## 6. Data

Migrations `0028_review_queue.sql` (`review_item`, `field_value.bbox`, source `review`) and `0029_review_permission.sql` (`review.process` seeded to
existing tenants). `review_item` has forced RLS; one open or claimed item per job (unique partial index).

Unknown references in a request body (a template, a field key) are `400 VALIDATION_FAILED`, as everywhere else in the API (unknown role,
group, permission or stamp); `422` is kept for values that fail the template's rules (`METADATA_INVALID`) and for quotas.

**Value provenance (integration).** `GET /documents/{id}/metadata` carries `provenance: {fieldKey: {source, confidence}}` for every non-empty
value, `source` = `user | extraction | review | import | lookup` (the `field_value.source` column), `confidence` 0..1 or null. For a multi-value
field the lowest confidence wins. The Metadata tab prints it under the value as text ("Source: extraction · confidence 94%", "Source: review");
values typed in the form carry no note. `VersionMetadata` (version compare) has no provenance.

## 7. Known gaps

Barcode decoding (barcode rules and hints are accepted and stored but never get an input); lookup is a no-op port (`LOOKUP_PORT`).

## 8. UI (T9.40 to T9.43)

Routes (web app, `review.process` unless noted; others get the 403 page):

| Route | Screen |
|---|---|
| `/review` | Review queue S14: filters (template, reason, folder, claimed by anyone / me / nobody / someone else), claim and release, who holds an item and until when, badge in the side nav (`count`) |
| `/review/:itemId` | Review workbench S15 |
| `/admin/templates/:templateId/autofile` (`admin.templates`) | Classification rules, extraction hints per field, "Test against a document"; opened from the template editor ("Auto-filing") |

Behaviour worth knowing:

* The badge reads `GET /review-items?limit=1` (`count`); `review.updated` on `/me/stream` invalidates every review query (queue, badge, an open item). Polling every 30 s in the queue is the fallback.
* Opening the workbench claims the item (`claim`, renewed every 4 minutes while open, `release` on leaving without finishing). `409 REVIEW_CLAIMED` / `REVIEW_NOT_CLAIMED` (also from the draft, capture, reclassify, submit and reject calls) lock the workbench and show "You no longer hold this item"; `REVIEW_CLOSED` shows the item as closed.
* The page is the server page image (`/documents/{id}/pages/{n}`, `size=view|zoom`); boxes are drawn in percent, so they follow zoom. First problem field = first reason with a `field`, else the first field without a proposed value. The page opens at 150% scrolled to that field's `bbox`.
* Click = `capture {fieldKey, page, x, y}`, drag = `{x, y, w, h}`. The keyboard alternative ("Pick words from the page text") lists `GET /documents/{id}/pages/{n}/text` words, one word is sent as its centre point, several as their bounding rectangle. `captured: null` shows "No word there".
* The draft is saved 800 ms after the last change (`PUT /review-items/{id}` with `{templateId, values: {key: {value, bbox}}}`); the form reads the draft over the proposal on open. Ctrl+Enter (or the Submit button) validates the form and calls `submit` with the same payload; `METADATA_INVALID` errors are mapped to fields by `errors[].path` / `field`.
* Re-extracting with another template (`reclassify`) and rejecting (`reject {reason}`) both ask for confirmation first.
* The template rules page saves `PATCH /templates/{id} {classificationRules, extractionHints}` and then one `PATCH /templates/{id}/fields/{fieldId} {extractionHints}` per changed field, each with the ETag of the previous answer. A 400 maps `errors[].path` (`classificationRules.keywords.0.pattern`, `extractionHints.minConfidence`, `fields.<i>.extractionHints.regex.pattern`) to the inputs. Barcode rules and hints can be edited but are marked "Not available yet".
* Mocks: `dms.mock.sample=phase9` (Invoice rules and hints, ivan as indexer, two invoices in review, one claimed by Maria); `dms.mock.review.leaseLost=1` makes every review write answer 409 `REVIEW_NOT_CLAIMED`.

Gaps and contract mismatches:

* Resolved at integration: the metadata response carries `provenance` (section 3) and the Metadata tab shows source and confidence.
* Rotate, split and delete-blank are not review actions (no endpoints): the workbench says so and links to the viewer.
* Resolved at integration: the item carries `versionNo`; the workbench page image and the word picker request that version, so the boxes match the page they were read on.
* Folder names in the queue come from one `GET /folders/{id}` per distinct `folderId` (the item only carries the id).
