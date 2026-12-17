# Phase 9 demo: auto-filing and review

Invoices dropped into a folder are recognised, their fields are read from the page, and clean ones are filed without anyone touching them.
Doubtful ones wait in a review queue where a reviewer corrects them, and the job resumes.

Automated version: `pnpm demo:verify 9` runs the cross-tenant probe, `pnpm test:isolation`, then `tools/demo/phase9-probe.mjs` (rules, five
invoices, queue, lease, submit-resume, search; each run uploads fresh copies).

API reference: [`docs/planning/phase9-interfaces.md`](../planning/phase9-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase9
```

`demo:phase9` runs `demo:phase8`, then creates the folder **Finance / Invoice inbox** and the template **Invoice** (rules: keywords "invoice" and
"total", the inbox folder; hints for Invoice no, Vendor, Date, Amount). Fixtures: `tools/demo/fixtures/invoices/invoice-1..4.png` (clean) and
`invoice-5-degraded.png` (faint vendor line).

## Steps

1. Sign in as `alice` / `demo` on http://acme.localhost:8080, open **Finance / Invoice inbox** and drop the five invoices.
   Expected: after the OCR the four clean invoices are active, with template Invoice and Invoice no, Vendor, Date, Amount filled in.
2. The fifth stays in status **review**: its vendor was read with low confidence.
3. Sign in as `ivan` / `demo`. The review queue (`GET /api/v1/review-items`) lists the degraded invoice with the reason `LOW_CONFIDENCE` on `vendor`.
   Claim it (a second reviewer gets 409 for 15 minutes).
4. Correct the vendor to `Acme SA` (or capture it from the page: `POST /review-items/{id}/capture` with a point on the word) and submit.
   Expected: the job completes, the document becomes active, the vendor value has source `review`.
5. Search `vendor:"Acme SA"`: the invoice is found. Search `amount:>1000` to list the invoices above 1000.
6. As `admin`, `GET /api/v1/admin/classification/rules` lists the rules; `POST /api/v1/admin/classification/test {documentId}` shows the candidates and
   the values it would extract, without changing anything.
7. Isolation: on http://globex.localhost:8080 the same review item ids answer 404.
