# Phase 13 interfaces: SLAs, notifications, delegation, connector hook (CORE contract for the UI stream)

Builds on [`phase12-interfaces.md`](phase12-interfaces.md). Code: `@dms/domain/workflow` (SLA fields, `external` step), `packages/core/src/workflow/*`
(`sla.service.ts`, `notifier.ts`, `notifications.service.ts`, `workflow-notifier.ts`), `packages/core/src/platform/clock.ts`, `packages/core/src/repository/acl-grants.ts`,
`apps/api/src/{notifications,dev}`, `apps/worker/src/jobs/workflow.job.ts`, migration `0034_sla_notifications.sql`. Integration tests: `apps/api/src/phase13.int.test.ts`.
Generated client: `packages/api-client` (tags `workflow`, `notifications`; `listNotifications`, `readNotification`, `readAllNotifications`, `getNotificationSettings`, `updateNotificationSettings`, `delegateTask`, `bulkCompleteTasks`, `replyToWorkflowConnector`).

## 1. Definition additions (admin A6 is read only, so this is for tools and the seed)

```jsonc
"manager": {
  "type": "task", "title": "Manager approval {invoiceNo}", "assignee": { "type": "user", "id": "<uuid>" },
  "dueIn": "P2D",                       // as before
  "remindBefore": "PT12H",              // new: remind the assignee this long before dueAt (shorter than dueIn)
  "escalation": {                       // new: needs dueIn
    "after": "PT1H",                    // optional, after dueAt (default: when it is due)
    "action": "remind" | "reassign" | "escalate",
    "to": { "type": "user" | "group" | "role", "id": "<uuid>" }   // required for reassign and escalate; unknown ids are 400 steps.<k>.escalation.to.id
  }
}
```
Parallel `tasks[]` take the same three fields. Actions: **remind** re-notifies the assignee (overdue); **reassign** replaces the assignee by `to` (claim cleared; the previous assignee loses the task); **escalate** keeps the assignee and adds `to`
as a second holder who may act on the task (a group's members see it in their **Queue**, a user's in **Mine**).

**External step** (T13.04): `{"type":"external","connector":"esign","request":{...},"next":<next>,"onError":<next>?,"name"?}`.

## 2. Task: SLA fields (all on `Task` and `TaskDetail`)

`slaState`: `on_time | due_soon | overdue | escalated`. `escalated` once the escalation fired (it stays); `overdue` past `dueAt`; `due_soon` past `remindAt` (or within 24 h of `dueAt` when no reminder is set); else `on_time` (tasks without a due date are `on_time`).
`overdue` (boolean) keeps its Phase 12 meaning. Also: `remindAt`, `escalateAt`, `escalationAction` (`remind|reassign|escalate|null`), `escalatedAt`, `escalatedTo` (`TaskAssignee|null`, set for `escalate`),
`delegatedFrom` (`{id,displayName}|null`), `canDelegate` (open and you are an assignee/escalation target without another claimer, or you hold `admin.workflows`).
`canComplete` is true for the escalation target too. History kinds added: `task_reminded`, `task_overdue`, `task_escalated` (data: action), `task_reassigned` (unused), `task_delegated`, `external_requested`, `external_replied`.

The clock: `Clock` port (`now(trx)`), `SystemClock` (default), `DevClock` with `DEV_CLOCK=1` (per-tenant offset in `dev_clock`). `dueAt`, `overdue`, `slaState` and the `overdue` counter use it. The worker evaluates SLAs every minute per tenant
(`workflow.sla`); each action is stamped once (`reminded_at`, `overdue_at`, `escalated_at`), so it is idempotent and late runs still behave. A task already overdue when first seen skips its reminder.

## 3. Dev clock (DEV ONLY)

`POST /api/v1/dev/clock` `{"offset":"+3d"}` (units d, h, m; sign required; relative to real time, not cumulative) or `{"reset":true}`. 200 `{offsetMs, now, realNow, evaluated:{reminded,overdue,escalated}}`. Any signed-in user; audited (`dev.clock_set`).
The route exists **only when `DEV_CLOCK=1`** (API and worker); otherwise it is 404 and absent from `openapi.json`/the client. The UI should not call it (the demo uses `pnpm demo:clock`).

## 4. Notifications (the bell)

| Route | Notes |
|---|---|
| `GET /api/v1/notifications?unread=true\|false&limit&cursor` | The caller's own, newest first. `NotificationPage {items, nextCursor, unreadCount}`; `unreadCount` ignores the filter (badge). `Notification {id, eventType, title, body, link, documentId, taskId, read, readAt, createdAt}`; `link` is an in-app path (`/tasks/{id}`, `/documents/{id}`) |
| `POST /api/v1/notifications/{id}/read` | 200 `Notification` (idempotent); 404 for somebody else's |
| `POST /api/v1/notifications/read-all` | 200 `{updated, unreadCount}` |
| `GET /api/v1/me/notification-settings` | `{items:[{eventType,label,email}]}` for every event type (default `email: true`; the bell always receives them) |
| `PUT /api/v1/me/notification-settings {items:[{eventType,email}]}` | Partial update; answers with all settings. Unknown event type: 400 |

Event types: `task.assigned`, `task.reminder` (due soon or overdue), `task.escalated`, `task.delegated`, `workflow.completed`, `workflow.rejected` (the last two go to the user who started the run; auto-started runs have none).
Recipients of a group/role assignee or escalation target are its members (first 100); the actor is not notified of their own assignment. Emails: subject = the title (e.g. `Task escalated: Manager approval INV-5100`), body with a link
(`TENANT_ORIGINS[0]` + `link`); sent by the worker (`notifications` outbox consumer, SMTP to Mailpit in dev), at most once per notification.

Realtime on `GET /api/v1/me/stream`: **`notification.created {notificationId}`** to the user (refetch the list/badge). `task.updated` also fires for the new events: `kind` = `reminded | overdue | escalated | reassigned | delegated` (besides Phase 12's),
and goes to the new holder **and the previous one** (refetch both inboxes); holders of the task always get it even without ACL access (workflow grants).

## 5. Delegate, bulk, grants

* `POST /api/v1/tasks/{id}/delegate {toUserId, comment?}` -> 200 **`Task`** (not `TaskDetail`: the caller may lose access to the document). Allowed for an assignee or escalation target (403 `TASK_NOT_ELIGIBLE`; 409 `TASK_CLAIMED` while somebody else holds the claim) and for `admin.workflows`.
  Target rule: an existing **active** user of the workspace who is not already the user assignee: unknown id 400 `VALIDATION_FAILED`, disabled or same user 422 `DELEGATE_NOT_ELIGIBLE`; closed task 409 `TASK_CLOSED`; optional `If-Match`. The target becomes the user assignee (claim cleared, `delegatedFrom` set), is notified (`task.delegated`) and gets the grant below.
* `POST /api/v1/tasks/bulk-complete {taskIds (1..50), outcome, comment?}` -> **always 200** `{results:[{taskId,status:"completed"|"failed",code,message}], completed, failed}`, one result per id in request order (duplicates and unknown ids fail individually; `code` is the problem code:
  `TASK_NOT_ELIGIBLE`, `TASK_CLOSED`, `TASK_CLAIMED`, `COMMENT_REQUIRED`, `VALIDATION_FAILED`, `NOT_FOUND`). Each task is its own transaction (a failure never rolls back the others) and audited as `task.completed`; the call as `task.bulk_completed`.
* **Workflow grants** (`acl_grant`): while a task is open, the user assignee, a claimer and an escalation/reassign target (user, group or role) hold `readMeta + readContent` on the document. Revoked when the task completes, is cancelled (cancel, sibling cancelled), is delegated away, claim released or reassigned.
  Honoured by `DocumentAccessService` (document, metadata, content, workflows...) and by task visibility/lists; **not** by search, folder listings or ACL views. A user who only holds a grant gets 404 once it ends; `POST .../complete` still answers (document summary reduced to name and status).
  Group assignees of normal steps get no grant (their ACL access is what Phase 12 required).

## 6. Connector hook

* A run entering an `external` step has `status: "awaiting_external"`, `currentStep` = that step and `awaiting {connector, requestId, requestedAt}`; no task is created. The document stays `in_workflow`; a second start is 409 `WORKFLOW_RUNNING`; cancelling works.
* `workflow.connector_requested {instanceId, documentId, defKey, defVersion, runNo, requestId, connector, stepKey, request}` is emitted; a connector answers with `POST /api/v1/workflows/{id}/external-reply {result:"ok"|"error", requestId?, data?}` (`admin.workflows`, or `startWorkflow` on the document) -> 200 `WorkflowInstance`;
  `ok` follows `next`, `error` follows `onError` (400 when the step has none). 409 `WORKFLOW_NOT_AWAITING` when the run is not waiting or `requestId` is stale. Emits `workflow.connector_replied {..., requestId, connector, result}`; history `external_requested`, `external_replied`.
* `WorkflowInstance.status` gains `awaiting_external` (Phase 12 clients treating unknown statuses as "running" are fine).

## 7. Problem codes, events, audit, schema

New codes: `DELEGATE_NOT_ELIGIBLE` 422, `WORKFLOW_NOT_AWAITING` 409. New events: `task.reminded`, `task.overdue`, `task.escalated`, `task.reassigned` (declared), `task.delegated`, `workflow.connector_requested`, `workflow.connector_replied`, `notification.created`.
Audit: `task.reminded|overdue|escalated` (system), `task.delegated`, `task.bulk_completed`, `workflow.connector_requested|replied`, `notification.read|read_all`, `notification_settings.updated`, `dev.clock_set`.
Tables (tenant-owned, forced RLS): `acl_grant`, `notification`, `notification_setting`, `dev_clock`; columns on `workflow_task` (SLA, escalation target, `delegated_from`) and `workflow_instance.external`.

## 8. Known gaps

Claims still never expire; no business calendar (a day is 24 h); `reassign` and `escalate` run once per task; notifications are not paged beyond the cursor and are never deleted; email is plain SMTP without retry beyond the job queue's; grants are not in search filtering (D-24).
