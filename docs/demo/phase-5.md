# Phase 5 demo: search

Full-text and metadata search with the permissions applied in SQL (results, counts, facets and suggestions never
include a document the user cannot read), a query language (phrases, `field:value`, ranges, fuzzy `~`, prefix `*`,
AND/OR/NOT), saved searches that always run with the rights of whoever runs them, live indexing through the
outbox, user invitations by email, and an admin folder tree with **take ownership**. The demo runs in **acme**
(password `demo` for every user).

Automated version: `pnpm demo:verify 5` runs, against the seeded stack, the cross-tenant probe, `pnpm test:isolation`
(every OpenAPI operation including the 13 new ones must answer 404 across tenants, plus a **search** module: globex
searches, fuzzy searches and suggestions for acme's names find nothing), the Phase 5 API probes
(`tools/demo/phase5-probe.mjs`), then the browser script `apps/web/e2e/demo/phase5.demo.ts` (steps 1–9 in Chromium;
the invitation is read through Mailpit's API and completed on Keycloak's set-password page). The probes
invite `invited.probe@acme.test` once (a second run reports the 409 as expected) and rename one report for the latency
check, then rename it back.

API reference for this phase: [`docs/planning/phase5-interfaces.md`](../planning/phase5-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase5
```

`demo:phase5` runs `demo:phase4` (the Phase 0 stack, the Phase 2 users, groups, Finance/HR trees and ACLs, Phase 3
"Annual report" and "ACME INV-4471", Phase 4 tags), then, through the API:

| What | Where | Why |
|---|---|---|
| template **Invoice** (Invoice no, Vendor, Date, Amount EUR, Paid) | tenant | fields and facets |
| **ACME INV-4471**: Vendor "Acme SA", 1,240.00 EUR, tags paid, q4; **shared with bob** (Viewer) | Finance / Invoices 2026 | steps 2, 6 |
| ~100 invoices of 6 vendors (template, amount, tag paid/unpaid alternating within each vendor), ~100 reports, ~100 HR letters | Finance, Finance / Invoices 2026, HR / Contracts | facets, paging, latency |
| **Acme Corporation - framework contract** | Finance | fuzzy `acmee~` |
| **HR / Private** (ACL: bob Owner only, *no* Administrator role) with "Salary review 2026 - confidential" | HR | step 9 |
| saved search **Unpaid invoices** by alice, shared with the group finance | — | maria runs it with her rights |
| role **Member** (no system permission) | — | step 8 |

Documents go through the ingest pipeline (text extraction), then the worker's outbox relay and `search` consumer
index them live; the script waits until alice can find them (and queues `POST /admin/search/reindex` if that takes
more than 2 minutes, which should not happen). At the end it prints the URLs: http://acme.localhost:8080/search,
http://acme.localhost:8080/admin/folders and Mailpit http://localhost:8025. `DMS_DEMO_DOCS=120 pnpm demo:phase5` generates fewer documents.

## Checklist (MASTER_PLAN Phase 5 demo script)

1. Log in as **alice**. Press `/`, type `acme`. Expected: suggestions (documents, tags, fields); Enter opens results
   with highlighted snippets (`<mark>`) and, for text hits, the page number.
2. Search `vendor:"Acme SA" amount:[1000 TO 5000]`. Expected: the two terms become chips; only matching invoices
   (21: ACME INV-4471 and 20 generated Acme SA invoices in that range, newest first). The **Document type** and
   **Tags** facets show counts; tick **paid**. Expected: the count drops (about half) and is announced. Facet counts
   are those of the current results (conjunctive).
3. **Clear all**, search `acmee~`. Expected: fuzzy matches on "Acme" in names (Acme SA invoices, ACME INV-4471,
   Acme Corporation - framework contract), the matching word marked. **Search in…** → **Finance / Invoices 2026**.
   Expected: only that subtree (the framework contract, in Finance, drops out).
4. Search `acme`, open a hit's page link (`p. N`). Expected: the viewer lands on that page (no `page=` in the URL for
   page 1) with Find prefilled with the marked word and "1 of N" matches.
5. **Save search** "Big Acme invoices", shared with the group **finance**. Log in as **maria**: **Saved searches**
   (Maria Manager) shows it (and "Unpaid invoices" from alice); **Run** opens Search with the stored query, with
   *her* rights.
6. Log in as **bob**, search `acme`. Expected: **no Finance results and no facet count includes them**, except
   ACME INV-4471, which is shared with him. `vendor:` suggestions only offer "Acme SA".
7. Rename a document, then search a word of its new name. Expected: found within 5 s, typically < 0.5 s (live
   indexing: outbox → NOTIFY → relay → `consumer.search` job → projection). Words inside file names are searchable
   ("report" finds "report.pdf").
8. Log in as **admin**. **Admin → Users → Invite user**: Nina (`nina@acme.test`), role **Member**, group **finance**.
   Expected: the user is listed at once with status **Active** (pre-provisioned with the group; there is no separate
   "Invited" status); the "Update your password" email arrives in **Mailpit** (http://localhost:8025); Nina follows
   the link, sets her password, signs in (username = her email) and sees Finance. Inviting the same email again:
   "A user with this email already exists." on the email field (409 `EMAIL_TAKEN`). In **globex** (Globex SSO) the
   same action is refused (422 `EXTERNAL_IDP_MANAGED`): users come from the identity provider.
9. **Admin → Folders**. Expected: every folder in tree order, including **HR / Private** marked "No admin access"
   with its permissions (Bob Brown: Owner). **Take ownership of HR / Private…**: an empty reason is refused; reason
   "Audit request". Expected: the Permissions dialog opens on it with the Administrator role as Owner (the folder's
   own ACL edited in place); the row no longer says "No admin access"; `GET /audit` has `folder.ownership_taken`
   (severity high) with the reason. Search now finds "Salary review 2026" for the admin.

## What the probes check (`pnpm demo:verify 5`)

- query language: `vendor:"Acme SA" amount:[1000 TO 5000]` → ACME INV-4471, every hit with vendor Acme SA;
  `acmee~` → Acme documents; facets template/tag/modified; `vendor:[a TO b]` → 400 `SEARCH_QUERY_INVALID`
- ACL leaks: bob's only Finance hit is the shared invoice; his template filter total ≤ 1; his tag facet has no
  "unpaid"; his `vendor:` suggestions only "Acme SA"; ivan sees nothing of Finance/HR; the HR / Private document:
  bob 1, alice 0, admin 0 (WARN instead when step 9 already ran)
- saved searches: maria runs "Unpaid invoices" (only unpaid); bob (not a sharee) 404; alice's search shared with bob
  runs with bob's rights; bob cannot PATCH it (403)
- live indexing: a renamed report is found by a unique token within 5 s
- cross-tenant: gina's search for "acme" returns nothing of acme; scope to an acme folder → 404
- invitations: admin invites `invited.probe@acme.test` (201, email in Mailpit) then 409 `EMAIL_TAKEN`; alice 403;
  globex 422 `EXTERNAL_IDP_MANAGED`
- admin folders: HR / Private listed with its entries, no document names in the tree, alice 403, take-ownership
  without a reason → 400

## Known gaps (by design for Phase 5)

- **Scale.** Postgres FTS under forced RLS: `@@`, `<@` and the trigram functions are not LEAKPROOF, so they cannot be
  index conditions; a search filters the caller's readable documents (`acl_id = any(…)`, leakproof) then matches.
  Measured p95 ≈ 25 ms on ~300 documents (API integration test). Past ~100k readable documents per user the exit
  is the OpenSearch adapter behind the same `SearchProvider` contract suite, or marking `ts_match_vq` LEAKPROOF as
  the database owner after review.
- Saved searches store the query only; there are no alerts or schedules. The cursor is an offset (max 10,000).
- Workflow and break-glass grants do not widen search results (D-24).
- Invited users must set their password within 72 h; resending is done in Keycloak for now.
- Take ownership adds the Administrator **role**; it is not undone automatically.
