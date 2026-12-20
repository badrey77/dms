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

Sign in at http://acme.localhost:8080 as `alice` / `demo` (Alice Martin, AP clerk), `maria` / `demo` (Maria Manager) or `admin` / `demo`. After the seed the
**Invoice inbox** is empty ("This folder is empty"); filed invoices stay in it.

## Steps

1. **Upload.** As `alice` / `demo`, drag `invoices/acme-4800.pdf` into **Finance / Invoice inbox**. Wait for it to be filed (the Invoice template is applied and
   invoice no, vendor, date and amount are extracted). Expected: open the document: the badge next to the version reads **In workflow** (not Active).
   API: `GET /api/v1/documents/{id}` `status: "in_workflow"`; `GET /api/v1/documents/{id}/workflows` shows run 1 with one open task.
2. **Review.** Click **Tasks** in the side navigation (its badge counts your tasks plus your group queues). The task is assigned to the AP clerks group, so
   **Review invoice INV-4800** is in the **Queue** tab, not in **Mine**, until somebody takes it with **Claim** (it then moves to **Mine**; **Release** puts it back).
   The **Step** column shows the workflow and its run (`Invoice approval #1`); the task title carries the step. Open it: the document is embedded on the left, the metadata summary and the decision form on the right. Type `ok` in **Comment** and click **Approve** (completing an
   unclaimed task claims it). Expected: you are back in the inbox, a toast says "Review invoice INV-4800: Approve", and the workflow moves on.
   API: `GET /api/v1/tasks?view=queue`, `POST /api/v1/tasks/{id}/claim`, `POST .../comments {"body":"ok"}`, `POST .../complete {"outcome":"approve","comment":"ok"}`.
3. **Manager.** Sign in as `maria` / `demo`. **Tasks → Mine** shows **Manager approval INV-4800**, with its due date and SLA text (an overdue task reads "Overdue 1 day" with
   a warning icon). Open it: the document is embedded (amount 4 800 is over 1 000, so step 2 applies). Click **Reject** with an empty comment. Expected: the form stays
   put and says "A comment is required to Reject" (the API would answer 422 `COMMENT_REQUIRED`); enter a comment and click **Reject** again.
   If somebody else took or finished the task meanwhile, a banner says so ("Someone else took this task" / "This task is closed") and nothing is changed.
4. **Back to Filed, restart, Active.** As `alice`: open the document: the badge is **Filed**. The **Workflow** tab lists run 1 with every step, who decided and each outcome and
   comment (started, review approved, manager rejected, completed: rejected). **Start workflow** (in the tab or the document's **More actions** menu) → `Invoice approval` →
   **Start workflow**: run 2 is a new instance with its own history and the badge is **In workflow** again (a second start while one runs shows "A workflow is already running").
   Approve as `alice` (Queue, **Claim**, **Approve**), then as `maria`. Expected: the document's badge is **Active**, the tab shows both runs, run 2 **Approved**.
   API: `POST /api/v1/documents/{id}/workflows {"definitionKey":"invoice-approval"}` returns 201 (409 `WORKFLOW_RUNNING` while a run is in progress).

**Admin.** As `admin` / `demo`, **Admin → Workflows** lists every definition version with its trigger and state; **Enable** / **Disable** switch a version (enabling one disables the other
version of the same key), **Steps** shows the steps read only (assignee, SLA, where each outcome leads).

Automated browser version: `pnpm demo:verify 12` runs `apps/web/e2e/demo/phase12.demo.ts` (steps 1 to 4 above). Each run builds its own invoice with a fresh number `INV-<4 digits>` from
the generator of the fixture (the Invoice template's duplicate check would send a second `INV-4800` to review), so the task titles of a run carry that number; the seeded fixture is
left alone for the manual demo.

Not on the script, same API: a small invoice (800) needs only the clerk; `admin` reads the definition and can disable it (`POST /api/v1/workflow-defs/{id}/disable`): new invoices
then file straight to Active; tasks are 404 for people who cannot read the document and for other workspaces.

## What to check besides the steps

- Claiming: with a second AP clerk, the task leaves his queue when alice claims it; he gets 409 `TASK_CLAIMED` if he tries to complete it.
- Only one run at a time per document; cancelling (`POST /api/v1/workflows/{id}/cancel`) puts the document back to **Filed**.
- The review queue (Phase 9) and the task inbox are separate (D-20): a document waiting in review has no task.
