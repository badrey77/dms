# Phase 12 demo: workflow approvals

An invoice of 4 800 is uploaded. Once it is filed it goes into the seeded workflow `invoice-approval`: the AP clerks review it, and because the amount is over 1 000
the manager approves it too. The manager rejects it (a comment is required), the clerk restarts the workflow, and this time it ends **Active**.

Automated version: `pnpm demo:verify 12` runs the cross-tenant probe, `pnpm test:isolation` (the new routes are in the OpenAPI enumeration) and
`tools/demo/phase12-probe.mjs` (every API step below). The probe uploads its own invoices with fresh invoice numbers, so it is re-runnable.

API reference: [`docs/planning/phase12-interfaces.md`](../planning/phase12-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase12           # full reset and seed
pnpm demo:phase12 --only    # only the Phase 12 setup, on a stack already seeded with Phase 11
```

`demo:phase12` runs `demo:phase11`, then creates the group **AP clerks** (member: `alice`), gives `maria` read access to **Finance / Invoice inbox**, and publishes the
workflow definition **invoice-approval** (trigger: a document of the template *Invoice* is filed):

| Step | Title | Assignee | Outcomes |
|---|---|---|---|
| 1 | Review invoice {invoiceNo} (due in 2 days) | AP clerks | Approve: if amount > 1 000 go to step 2, else approved. Reject: comment required |
| 2 | Manager approval {invoiceNo} (due in 3 days) | maria | Approve: approved. Reject: comment required |

The fixture is `tools/demo/fixtures/invoices/acme-4800.pdf` (invoice no INV-4800, vendor Acme SA, total 4 800,00; regenerate with `pnpm demo:fixtures:phase12`). It has a text
layer, so extraction reads it at full confidence and it files without review. Sign in again if you were already signed in as `alice` before the seed (her group membership is new).

## Steps

1. **Upload.** As `alice` / `demo`, drag `invoices/acme-4800.pdf` into **Finance / Invoice inbox**. Wait for it to be filed (the Invoice template is applied and
   invoice no, vendor, date and amount are extracted). Expected: the document's status is **In workflow** (not Active).
   API: `GET /api/v1/documents/{id}` `status: "in_workflow"`; `GET /api/v1/documents/{id}/workflows` shows run 1 with one open task.
2. **Review.** Open **Tasks**: the task **Review invoice INV-4800** is in alice's AP clerks queue (`view=queue`; it moves to **Mine** when she claims it; the badge counts it).
   Open it: the document is embedded. Comment `ok`, **Approve**. Expected: the task is completed and the workflow moves on.
   API: `GET /api/v1/tasks?view=queue`, `POST /api/v1/tasks/{id}/claim`, `POST .../comments {"body":"ok"}`, `POST .../complete {"outcome":"approve","comment":"ok"}`.
3. **Manager.** Sign in as `maria` / `demo`. **Tasks → Mine** shows **Manager approval INV-4800** with the document embedded (amount 4 800 is over 1 000, so step 2 applies).
   Choose **Reject**. Expected: a comment is required (422 `COMMENT_REQUIRED` from the API); enter one and submit.
4. **Back to Filed, restart, Active.** As `alice`: the document is back to **Filed** and its **Workflow** tab lists run 1 with every step, who decided and each outcome and
   comment (started, review approved, manager rejected, completed: rejected). **Start workflow** → `invoice-approval`: run 2 is a new instance with its own history. Approve as
   `alice`, then as `maria`. Expected: the document's status is **Active**, the tab shows both runs.
   API: `POST /api/v1/documents/{id}/workflows {"definitionKey":"invoice-approval"}` returns 201 (409 `WORKFLOW_RUNNING` while a run is in progress).

Not on the script, same API: a small invoice (800) needs only the clerk; `admin` reads the definition and can disable it (`POST /api/v1/workflow-defs/{id}/disable`): new invoices
then file straight to Active; tasks are 404 for people who cannot read the document and for other workspaces.

## What to check besides the steps

- Claiming: with a second AP clerk, the task leaves his queue when alice claims it; he gets 409 `TASK_CLAIMED` if he tries to complete it.
- Only one run at a time per document; cancelling (`POST /api/v1/workflows/{id}/cancel`) puts the document back to **Filed**.
- The review queue (Phase 9) and the task inbox are separate (D-20): a document waiting in review has no task.
