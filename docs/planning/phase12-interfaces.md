# Phase 12 interfaces: workflow approvals (CORE contract for the UI stream)

Decisions: D-24 (in-house engine), D-20 (review items stay separate from tasks). Screens: S16 task inbox, S17 task detail, S18 start dialog,
S19 Workflow tab, A6 admin Workflows. Code: `@dms/domain/workflow` (pure engine), `packages/core/src/workflow/*`,
`apps/api/src/workflow/*`, migration `0033_workflow.sql`. Integration tests: `apps/api/src/phase12.int.test.ts`.

All JSON resources carry `W/"<rowVersion>"` ETags; `If-Match` on task actions and definition enable/disable is **optional** (checked when sent, 412
on mismatch). Problem codes are in `ERROR_CODES` (section 6). Generated client: `packages/api-client` (tag `workflow`).

## 1. Definitions (admin A6, start dialog S18)

A definition is JSON, validated by `WorkflowDefinitionSchema` (`@dms/domain/workflow`). The order of `steps` and `outcomes` is kept (stored as `json`).

```jsonc
{
  "key": "invoice-approval", "name": "Invoice approval", "description": "...",
  "trigger": { "templateKey": "invoice", "condition": { ">": [{ "var": "amount" }, 100] } },  // optional: auto-start when a matching document is filed
  "start": "review",
  "steps": {
    "review": {                       // a task step
      "type": "task", "name": "Review", "title": "Review invoice {invoiceNo}",
      "assignee": { "type": "group", "id": "<uuid>" },   // user | group | role | { "type": "expression", "expr": <JSONLogic yielding a user id> }
      "dueIn": "P2D",                 // SLA (ISO 8601: P2D, PT4H, P1DT12H); the task's dueAt = creation + dueIn
      "outcomes": {                   // 1..8; key = ^[a-z][a-z0-9_]{0,31}$
        "approve": { "label": "Approve", "next": [ { "when": { ">": [{ "var": "amount" }, 1000] }, "next": "manager" }, { "next": "approved" } ] },
        "reject":  { "label": "Reject", "next": "rejected", "commentRequired": true }
      }
    },
    "sign": {                         // a parallel step: 2..10 tasks at once
      "type": "parallel", "mode": "all",              // all: every task approves (the first reject ends it); any: the first approve ends it (all rejected ends it)
      "tasks": [ { "key": "finance", "title": "...", "assignee": {...}, "dueIn": "P1D" }, ... ],
      "approve": "approved", "reject": "rejected", "rejectCommentRequired": true   // outcomes of its tasks are fixed: approve / reject
    },
    "approved": { "type": "end", "result": "approved" },   // approved -> document `active`; rejected -> document `filed`
    "rejected": { "type": "end", "result": "rejected" }
  }
}
```

* `next` is a step key, or a list of `{when?, next}`: the first entry whose `when` holds wins; the last entry has no `when` (the default).
* JSONLogic subset: `var == === != !== > >= < <= ! !! and or if ?: in + - * / % min max cat missing`. The data is the document metadata by field key at
  the top level (`{"var":"amount"}`; money counts as its amount) and under `fields`, plus `doc` (`id, name, status, template`).
* Titles take `{field_key}` or `{doc.name}`; the match ignores case and underscores (`{invoiceNo}` reads `invoice_no`); unknown placeholders are blank.
* A step cannot be reached from a missing end, a loop without an exit, or an unknown step: 400 with paths. A loop back (reject goes to an earlier step)
  is allowed and keeps one instance.

Routes (tag `workflow`):

| Route | Right | Notes |
|---|---|---|
| `GET /api/v1/workflow-defs?key&versions=latest\|all&enabled&limit&cursor` | any signed-in user | Users see **enabled** versions without `definition` (start dialog: list, then `POST /documents/{id}/workflows {definitionKey}`). `admin.workflows` sees all, latest version per key by default. Items: `WorkflowDefSummary {id,key,version,name,description,enabled,triggerTemplateKey,autoStart,stepCount,createdAt,rowVersion}` |
| `POST /api/v1/workflow-defs {definition, enabled=true}` | `admin.workflows` | 201 `WorkflowDef` (+ `definition`, `createdBy`, `runningInstances`), ETag, Location. Same `key` = next immutable version; `enabled` disables the previously enabled version of the key. 400 `VALIDATION_FAILED` with `errors[] {path, message}` (schema, graph, unknown user/group/role ids as `steps.<k>.assignee.id`, unknown `trigger.templateKey`) |
| `POST /api/v1/workflow-defs/validate {definition}` | `admin.workflows` | 200 `{valid, errors[]}`, nothing stored (editor feedback) |
| `GET /api/v1/workflow-defs/{id}` | `admin.workflows` | One version with its definition (A6 read-only steps). ETag |
| `POST /api/v1/workflow-defs/{id}/enable` / `disable` | `admin.workflows` | 200 `WorkflowDef`. Enabling disables the other enabled version of the key. Running instances keep their version. A disabled definition neither auto-starts nor starts manually |

There is no update or delete: publish a new version. The admin view is read-only plus enable/disable (D-24).

## 2. Runs on a document (Workflow tab S19, start dialog S18)

| Route | Right | Notes |
|---|---|---|
| `GET /api/v1/documents/{id}/workflows` | READ on the document | `{items: WorkflowInstance[]}`, newest run first. Each has `tasks` (all tasks of that run, oldest first) and `history` |
| `POST /api/v1/documents/{id}/workflows {definitionKey}` | `startWorkflow` right on the document | 201 `WorkflowInstance`. Document must be `filed` or `active`. 409 `WORKFLOW_RUNNING` (a run is in progress), 422 `WORKFLOW_NOT_STARTABLE` (status), `WORKFLOW_DEFINITION_DISABLED`, `WORKFLOW_ASSIGNEE_UNRESOLVED`; 400 for an unknown key |
| `POST /api/v1/workflows/{id}/cancel {reason?}` | `startWorkflow` on the document, or `admin.workflows` | 200. Open tasks are cancelled, the document returns to `filed` |

`WorkflowInstance`: `{id, documentId, defKey, defVersion, defName, runNo, status: running|completed|cancelled, result: approved|rejected|null, startMode: auto|manual,
startedBy, startedAt, endedAt, currentStep {key,name}|null, tasks[], history[], canCancel, rowVersion}`.
`history[]` (`seq` order): `{seq, kind, stepKey, stepName, taskId, taskTitle, actor {id,displayName}|null, outcome, comment, at}`, kinds
`started, task_created, task_claimed, task_released, task_completed, task_cancelled, completed, cancelled` (`completed` carries `outcome` = the result; `actor` null for the system).

A **restart** is a new instance (`runNo` + 1) with its own history; the earlier runs stay listed. `GET /documents/{id}` `status` is `in_workflow` while a run is
running; a reject or cancel leaves `filed`, a final approve `active`.

**Auto-start**: when the pipeline files a document (`document.filed`, same transaction as `filed -> active` before), the first enabled definition whose `trigger`
matches (template key, optional condition over the metadata) starts instead and the document becomes `in_workflow`. If the start fails (e.g. an assignee
was deleted) the document is still filed to `active` and `workflow.start_failed` is audited.

## 3. Tasks (inbox S16, detail S17)

| Route | Notes |
|---|---|
| `GET /api/v1/tasks?view=mine\|queue\|all&status=open\|completed\|all&documentId&workflow=<defKey>&overdue=true\|false&limit&cursor` | Sorted by due date (no SLA last), creation, id. `TaskPage {items, nextCursor, counts {mine, queue, overdue}}`; **counts are the badges** and ignore the filters |
| `GET /api/v1/tasks/{id}` | `TaskDetail`: the Task plus `document {id,name,status,mimeType,versionNo,templateName,fields}`, `siblings` (other tasks of the same step), `history`, `comments`, `instanceStatus`. ETag |
| `POST /api/v1/tasks/{id}/claim` / `release` | Group and role tasks. Claim is idempotent for the claimer; 409 `TASK_CLAIMED` when someone else holds it. Release by a non-claimer: 409 `TASK_CLAIMED`; by the claimer: back in the queue |
| `POST /api/v1/tasks/{id}/complete {outcome, comment?}` | 200 `TaskDetail` (the task is completed, the instance has advanced). 403 `TASK_NOT_ELIGIBLE`, 409 `TASK_CLAIMED` / `TASK_CLOSED`, **422 `COMMENT_REQUIRED`** when the outcome has `commentRequired` and the comment is blank, 400 for an unknown outcome. Completing an unclaimed group task claims it implicitly |
| `POST /api/v1/tasks/{id}/comments {body}` | 201 `TaskComment {id, author, body, createdAt}`. Anyone who can read the document, on open or closed tasks |

Views: **mine** = open tasks assigned to me directly (user assignee) or claimed by me (with `status=completed`: tasks I completed); **queue** = open, **unclaimed**
group or role tasks of groups/roles I belong to (the "group queues I'm in"); **all** = every task on documents I can read. A task assigned to a group is therefore in the
members' **queue** until someone claims it, then in the claimer's **mine** and gone from the others' queues. S16 should show Mine and Queue (tabs or one list with a
"Claim" action) and use `counts` for the badges.

`Task`: `{id, instanceId, documentId, documentName, folderId, workflow {key,name,runNo}, stepKey, title, status, assignee {type,id,displayName}, claimedBy, claimedByMe,
canComplete, canClaim, outcomes [{key,label,commentRequired}], outcome, comment, completedBy, completedAt, dueAt, overdue, createdAt, rowVersion}`. Render the buttons from `outcomes`
(label, and a required comment field when `commentRequired`); show SLA from `dueAt` / `overdue` (13: escalation is later).

**Visibility**: a task is 404 for users who cannot read its document (READ_META) and for other workspaces; a user who can read but is not an assignee gets the task with
`canComplete=false, canClaim=false` (403 `TASK_NOT_ELIGIBLE` if they try). Start/cancel and the task mutations are audited.

## 4. Document status

`status` gains no new value (`in_workflow` existed). The viewer/list can show **In workflow** and link to the Workflow tab. While `in_workflow` the ACL overlays are unchanged
(edit rights are not frozen in this phase).

## 5. Realtime (`GET /api/v1/me/stream`)

* `task.updated {taskId, documentId, kind, status}`: `kind` = `created | claimed | released | completed | cancelled | commented`. Sent to the task's assignees (the user, members
  of the group, holders of the role) and its claimer, if they can read the document. Re-read the list, the counts and an open task.
* `document.changed {documentId, folderIds, type}` with `type` = `workflow.started | workflow.completed | workflow.cancelled` (and the usual `document.activated`, ...): to readers of
  the document. Re-read the Workflow tab and the status.

## 6. Problem codes added

`TASK_CLAIMED` 409, `TASK_CLOSED` 409, `TASK_NOT_ELIGIBLE` 403, `COMMENT_REQUIRED` 422, `WORKFLOW_RUNNING` 409, `WORKFLOW_NOT_STARTABLE` 422, `WORKFLOW_DEFINITION_DISABLED` 422,
`WORKFLOW_ASSIGNEE_UNRESOLVED` 422. Definition errors are `VALIDATION_FAILED` with `errors[] {path, message}`.

## 7. Events (outbox) and audit

Events: `workflow.started|completed|cancelled` (aggregate = the instance), `task.created|claimed|released|completed|cancelled|commented` (aggregate = the task, payload carries the
assignee); thin payloads. Audit actions: `workflow_def.created|enabled|disabled`, `workflow.started|completed|cancelled|start_failed`, `task.claimed|released|completed|commented`.
Document lifecycle changes go through `DocumentLifecycleService` (`document.status_changed` audit, `document.activated` event on the final approve).

## 8. Demo data (`pnpm demo:phase12`)

Group **AP clerks** (alice), maria reads **Finance / Invoice inbox**; definition **invoice-approval** (auto-start for template Invoice); fixture
`tools/demo/fixtures/invoices/acme-4800.pdf` (INV-4800, 4 800,00, text layer). Users: alice (AP clerk), maria (manager), admin (definitions).
