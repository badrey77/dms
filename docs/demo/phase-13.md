# Phase 13 demo: SLAs, escalation and notifications

The manager approval of invoice INV-5100 is due in 2 days. The clock is moved 3 days ahead: the task becomes **Overdue**, then **Escalated** to the AP lead, who gets
an email and a notification. Then a task is delegated to a user who cannot read the folder: the temporary workflow grant lets her open the document until the task closes.

Automated version: `pnpm demo:verify 13` runs the cross-tenant probe, `pnpm test:isolation`, `tools/demo/phase13-probe.mjs` (every API step below) and the browser script
`apps/web/e2e/demo/phase13.demo.ts` (steps 1 to 5 in Chromium). The probe uses its own invoice number, puts the clock back and leaves INV-5100 as seeded. The browser script is re-runnable
too: it starts with `node tools/demo/phase13.mjs --only` (a fresh run of INV-5100 due in 2 days) and a clock reset, moves the clock with `tools/demo/clock.mjs` (the command behind `pnpm demo:clock`;
`page.request` cannot resolve `*.localhost` and the route needs a session), reads Mailpit from the test process, and resets the clock at the end. Run it after the probe, not at the same time.

API reference: [`docs/planning/phase13-interfaces.md`](../planning/phase13-interfaces.md).

## Run

```powershell
pnpm i
pnpm demo:phase13           # full reset and seed
pnpm demo:phase13 --only    # only the Phase 13 setup, on a stack already seeded with Phase 12
```

The demo compose starts the API and the worker with `DEV_CLOCK=1` (the dev-only route `POST /api/v1/dev/clock`). **If the stack was started before this phase, recreate the two
containers once**: `docker compose -f infra/docker-compose.yml --profile app up -d api worker` (the seed warns when the route is missing). The database migration `0034` runs with the `migrate` service.

`demo:phase13` runs `demo:phase12`, then:

| What | Detail |
|---|---|
| Group **AP leads** | member `bob` (the escalation target) |
| `invoice-approval` (new version) | the manager step has an SLA: due in 2 days, a reminder 12 hours before, **escalate to AP leads** 1 hour after it is overdue (maria keeps the task; the AP leads can act on it too) |
| `manager-approval` | one step "Manager approval {invoiceNo}" for `maria`, the same SLA; started by hand |
| Folder **Finance / Manager review** | `admin` owns it, `maria` reads it. **Not shared with `alice` or `bob`** |
| Invoice **INV-5100** (4 800,00) | filed in that folder with a running `manager-approval`: task **Manager approval INV-5100** for `maria`, due in 2 days. Running the seed again restarts it (a new run, due in 2 days) |
| The clock | reset to the real time |

Sign in at http://acme.localhost:8080 as `maria` / `demo` (Maria Manager), `bob` / `demo` (AP lead), `alice` / `demo` (AP clerk) or `admin` / `demo`.

## Steps

1. **The task.** As `maria`: **Tasks → Mine** shows **Manager approval INV-5100** with "Due in 2 days" (a clock icon, no colour needed).
   API: `GET /api/v1/tasks?view=mine`: `dueAt`, `dueInMs` (from the server's clock, so the wording follows `pnpm demo:clock`), `slaState: "on_time"`.
2. **Move the clock.** Run `pnpm demo:clock +3d` (back: `pnpm demo:clock reset`). The route shifts the workspace clock to real time + 3 days and evaluates the SLAs at once (the worker also does it every
   minute). Expected (refresh Tasks; the overdue mark and the escalation fire in the same evaluation): the Due column reads **Escalated · overdue 1 day** (alert icon, red text) with "Escalated to AP leads" under it; the task detail says
   "Escalated to AP leads on <date>" (`slaState: "escalated"`, `escalatedTo: AP leads`). To watch the two states apart, move to `+2910m` first (48 h 30 min: **Overdue 1 hour**; the escalation is due 1 hour after the due date), then `+3d`. The distance is worded from the server clock (`dueInMs`), so it follows the shifted clock. `maria` can still complete it; `bob` (AP leads) now has it in his
   **Queue** and can open the document through the grant, although the folder is not shared with him. Running the command again changes nothing (the actions are recorded once).
3. **The email.** Open Mailpit at http://localhost:8025. Expected: **Task escalated: Manager approval INV-5100** to bob's address (maria gets the same), with a link to `/tasks/{id}`.
   API: `GET http://localhost:8025/api/v1/search?query=subject:"Task escalated"`.
4. **The bell.** In the header the bell button reads "Notifications, N unread" with the count as a badge. It opens a panel with the latest notifications (title, time, Unread/Read, a link to the task;
   opening one goes to the task and marks it read); **Mark all read** clears the badge, **View all** opens `/notifications` and **Notification settings** (also in the account menu) lets you switch email off per event type. New
   notifications arrive live (`notification.created` on the stream, with a 30 s refresh as fallback).
   API: `GET /api/v1/notifications` (`unreadCount`, `link`), `POST /api/v1/notifications/{id}/read`, `POST /api/v1/notifications/read-all`, `GET|PUT /api/v1/me/notification-settings` (email per event type).
5. **Delegate.** Reset the clock and re-seed if you want a fresh task (`pnpm demo:clock reset`, `pnpm demo:phase13 --only`). As `maria`, open the task (or use **Delegate…** in its inbox row) and choose **Delegate…** → search `alice`, pick her
   (comment optional), **Delegate**. A person who cannot take the task (disabled, or already the assignee) is refused in the dialog (`DELEGATE_NOT_ELIGIBLE`). Expected: the task disappears from maria's inbox and appears in alice's (she gets a "Task delegated to you" notification). As `alice`, open the task and the document: it opens
   (read only) through the workflow grant, **even though Finance / Manager review is not shared with her** (details, the viewer and its pages; not Download: the grant is read and view only). Search does not list it for her: search does not honour workflow grants yet (known gap); she reaches it from the task. When she completes the task the grant ends and the document is no longer visible to her.
   API: `POST /api/v1/tasks/{id}/delegate {"toUserId":"<alice>","comment":"..."}`; `GET /api/v1/documents/{id}` as alice: 404 before, 200 after, 404 once the task is completed.

Not on the script: **bulk approve**. In **Tasks → Mine** tick rows (checkboxes), choose **Approve selected (n)**, add an optional comment and confirm: the dialog then lists what was approved and what failed with the
reason (claimed by someone else, already closed, ...), from the one 200 answer of `POST /api/v1/tasks/bulk-complete {taskIds, outcome, comment}`. Also the **connector hook**: a workflow
step of type `external` puts the run in `awaiting_external` and emits `workflow.connector_requested`; `POST /api/v1/workflows/{id}/external-reply {result:"ok"|"error", requestId}` resumes it (no real connector).

## Notes

* The browser steps (bell, **Delegate…**, bulk approve, SLA states) are in `apps/web/e2e/demo/phase13.demo.ts`; the same screens run on the mock build in `apps/web/e2e/phase13.spec.ts`
  (knob `localStorage dms.mock.workflow.sla = overdue | escalated` forces the SLA state without a clock).
* `DEV_CLOCK` must never be set in production: without it the route does not exist (404) and is not in the OpenAPI document.
