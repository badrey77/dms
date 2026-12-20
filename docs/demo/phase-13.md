# Phase 13 demo: SLAs, escalation and notifications

The manager approval of invoice INV-5100 is due in 2 days. The clock is moved 3 days ahead: the task becomes **Overdue**, then **Escalated** to the AP lead, who gets
an email and a notification. Then a task is delegated to a user who cannot read the folder: the temporary workflow grant lets her open the document until the task closes.

Automated version: `pnpm demo:verify 13` runs the cross-tenant probe, `pnpm test:isolation` and `tools/demo/phase13-probe.mjs` (every API step below). The probe uses its own invoice
number, puts the clock back and leaves INV-5100 as seeded, so it is re-runnable.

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
| `invoice-approval` (new version) | the manager step has an SLA: due in 2 days, a reminder 12 hours before, **escalate to AP leads** when overdue |
| `manager-approval` | one step "Manager approval {invoiceNo}" for `maria`, the same SLA; started by hand |
| Folder **Finance / Manager review** | `admin` owns it, `maria` reads it. **Not shared with `alice` or `bob`** |
| Invoice **INV-5100** (4 800,00) | filed in that folder with a running `manager-approval`: task **Manager approval INV-5100** for `maria`, due in 2 days. Running the seed again restarts it (a new run, due in 2 days) |
| The clock | reset to the real time |

Sign in at http://acme.localhost:8080 as `maria` / `demo` (Maria Manager), `bob` / `demo` (AP lead), `alice` / `demo` (AP clerk) or `admin` / `demo`.

## Steps

1. **The task.** As `maria`: **Tasks → Mine** shows **Manager approval INV-5100**, due in 2 days, on time.
   API: `GET /api/v1/tasks?view=mine`: `dueAt`, `slaState: "on_time"`.
2. **Move the clock.** Run `pnpm demo:clock +3d` (back: `pnpm demo:clock reset`). The route shifts the workspace clock to real time + 3 days and evaluates the SLAs at once (the worker also does it every
   minute). Expected: the task reads **Overdue**, then **Escalated** (`slaState: "escalated"`, `escalatedTo: AP leads`). `maria` can still complete it; `bob` (AP leads) now has it in his
   **Queue** and can open the document through the grant, although the folder is not shared with him. Running the command again changes nothing (the actions are recorded once).
3. **The email.** Open Mailpit at http://localhost:8025. Expected: **Task escalated: Manager approval INV-5100** to bob's address (maria gets the same), with a link to `/tasks/{id}`.
   API: `GET http://localhost:8025/api/v1/search?query=subject:"Task escalated"`.
4. **The bell.** In the app, the bell shows the unread notifications (task assigned, reminder, escalated), each linking to the task. **Mark all read** clears the badge.
   API: `GET /api/v1/notifications` (`unreadCount`, `link`), `POST /api/v1/notifications/{id}/read`, `POST /api/v1/notifications/read-all`, `GET|PUT /api/v1/me/notification-settings` (email per event type).
5. **Delegate.** Reset the clock and re-seed if you want a fresh task (`pnpm demo:clock reset`, `pnpm demo:phase13 --only`). As `maria`, open the task and choose **Delegate…** → `alice`
   (comment optional). Expected: the task disappears from maria's inbox and appears in alice's (she gets a "Task delegated to you" notification). As `alice`, open the task and the document: it opens
   (read only) through the workflow grant, **even though Finance / Manager review is not shared with her**. When she completes the task the grant ends and the document is no longer visible to her.
   API: `POST /api/v1/tasks/{id}/delegate {"toUserId":"<alice>","comment":"..."}`; `GET /api/v1/documents/{id}` as alice: 404 before, 200 after, 404 once the task is completed.

Not on the script, same API: **bulk approve** (`POST /api/v1/tasks/bulk-complete {taskIds, outcome, comment}`: one result per task, partial failure allowed), and the **connector hook**: a workflow
step of type `external` puts the run in `awaiting_external` and emits `workflow.connector_requested`; `POST /api/v1/workflows/{id}/external-reply {result:"ok"|"error", requestId}` resumes it (no real connector).

## Notes

* The browser steps (bell, **Delegate…**, bulk approve, SLA badges) are the UI stream's; this phase's `pnpm demo:verify 13` runs the probes (the Playwright script `phase13.demo.ts` comes with the UI).
* `DEV_CLOCK` must never be set in production: without it the route does not exist (404) and is not in the OpenAPI document.
