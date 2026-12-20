#!/usr/bin/env node
/**
 * Phase 13 probe (`pnpm demo:verify 13`, T13.90) against the seeded stack (`pnpm demo:phase13`, API and worker with DEV_CLOCK=1): the API
 * side of docs/demo/phase-13.md. It uses its own invoice number (the demo's INV-5100 is left as seeded) and puts the clock back at the end.
 *
 *  1. the task "Manager approval <no>" is assigned to maria, due in 2 days, on time
 *  2. the clock moves +3d: the task is overdue and escalated, the AP lead (bob) gets it in his queue and can open the document
 *  3. the email "Task escalated: Manager approval <no>" reaches Mailpit (:8025) for bob, with a link to the task
 *  4. maria's bell has unread notifications that link to the task; mark one read, then all
 *  5. delegation: after the clock is reset (a new run), maria delegates to alice: the task leaves maria's inbox, alice reads the
 *     document through the workflow grant (the folder is not shared with her), the grant ends when she completes it
 *  6. other workspaces get 404; the dev clock needs a session
 */
import { randomUUID } from 'node:crypto';
import { api, raw, signIn } from './session.mjs';
import { seedSlaSetup, setClock } from './phase13.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms, step = 1000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(step);
  }
}
const RUN = String(1000 + Math.floor(Math.random() * 8999));
const MAILPIT = process.env.MAILPIT_URL ?? 'http://localhost:8025';
const taskOf = (s, id) => api(s, 'GET', `/api/v1/tasks/${id}`);
const mine = (s, qs = 'view=mine') => api(s, 'GET', `/api/v1/tasks?${qs}`);

let admin;
try {
  admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const maria = await signIn('acme', 'maria');
  const bob = await signIn('acme', 'bob');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  const no = `INV-${RUN}`;
  const title = `Manager approval ${no}`;
  const reset = await setClock(admin, { reset: true });
  check('the dev clock route exists (API and worker run with DEV_CLOCK=1)', !!reset, reset ? '' : 'recreate api and worker with DEV_CLOCK=1');
  if (!reset) throw new Error('POST /api/v1/dev/clock is missing');
  const s = await seedSlaSetup(admin, alice, maria, bob, { no });
  // Sign in again: group memberships were just (re)written.
  const bob2 = await signIn('acme', 'bob');

  console.log('\n1. the task "' + title + '" is maria\'s, due in 2 days');
  const t = s.task;
  check('the task exists for maria, on time', !!t && t.title === title && t.slaState === 'on_time' && t.assignee.id === maria.me.user.id, JSON.stringify(t && { title: t.title, sla: t.slaState }));
  const inDays = (Date.parse(t.dueAt) - Date.now()) / 86_400_000;
  check('it is due in 2 days', inDays > 1.9 && inDays < 2.1, inDays.toFixed(3));
  check('it is in maria\'s Mine; alice and bob cannot see the document', (await mine(maria)).items.some((x) => x.id === t.id) && (await raw(alice, 'GET', `/api/v1/documents/${s.documentId}`)).status === 404 && (await raw(bob2, 'GET', `/api/v1/documents/${s.documentId}`)).status === 404);

  console.log('\n2. clock +3d: Overdue, then Escalated; the AP lead gets it');
  const ev = await setClock(admin, { offset: '+3d' });
  check('the evaluation escalated the task', ev?.evaluated.escalated >= 1 && ev.evaluated.overdue >= 1, JSON.stringify(ev?.evaluated));
  const t2 = await taskOf(maria, t.id);
  check('maria sees it as escalated (and still can complete it)', t2.slaState === 'escalated' && t2.canComplete && t2.escalatedTo?.id === s.apLeads.id, JSON.stringify({ sla: t2.slaState, to: t2.escalatedTo }));
  const queue = await mine(bob2, 'view=queue');
  check('the AP lead (bob) has it in his queue and can open the document', queue.items.some((x) => x.id === t.id && x.canComplete) && (await raw(bob2, 'GET', `/api/v1/documents/${s.documentId}`)).status === 200);
  const hist = (await api(admin, 'GET', `/api/v1/documents/${s.documentId}/workflows`)).items[0].history.map((h) => h.kind);
  check('the history has task_overdue and task_escalated once', hist.filter((k) => k === 'task_overdue').length === 1 && hist.filter((k) => k === 'task_escalated').length === 1, hist.join(' '));
  const again = await setClock(admin, { offset: '+3d' });
  check('evaluating again does nothing (idempotent)', again.evaluated.escalated === 0 && again.evaluated.overdue === 0);

  console.log('\n3. Mailpit: "Task escalated: ' + title + '"');
  const bobMail = bob.me.user.email;
  const mail = await waitFor(async () => {
    const r = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${bobMail} subject:"Task escalated"`)}`).then((x) => x.json()).catch(() => null);
    return r?.messages?.find((m) => m.Subject === `Task escalated: ${title}`);
  }, 60_000, 1500);
  check('the email reached the AP lead', !!mail, bobMail);
  if (mail) {
    const full = await fetch(`${MAILPIT}/api/v1/message/${mail.ID}`).then((x) => x.json());
    check('it links to the task', String(full.Text ?? '').includes(`/tasks/${t.id}`), String(full.Text ?? '').split('\n').find((l) => l.includes('/tasks/')) ?? '');
  }

  console.log('\n4. the bell: unread notifications, deep links, mark all read');
  const n1 = await api(maria, 'GET', '/api/v1/notifications');
  const esc = n1.items.find((n) => n.eventType === 'task.escalated' && n.taskId === t.id);
  check('maria has unread notifications, one links to the task', n1.unreadCount > 0 && esc?.link === `/tasks/${t.id}` && !esc.read, `${n1.unreadCount} unread`);
  const nb = await api(bob2, 'GET', '/api/v1/notifications');
  check('the AP lead was notified too', nb.items.some((n) => n.eventType === 'task.escalated' && n.taskId === t.id));
  const one = await api(maria, 'POST', `/api/v1/notifications/${esc.id}/read`);
  check('mark one read', one.read === true && (await api(maria, 'GET', '/api/v1/notifications')).unreadCount === n1.unreadCount - 1);
  check('bob cannot read maria\'s notification', (await raw(bob2, 'POST', `/api/v1/notifications/${esc.id}/read`)).status === 404);
  const all = await api(maria, 'POST', '/api/v1/notifications/read-all');
  check('Mark all read leaves none unread', all.unreadCount === 0 && (await api(maria, 'GET', '/api/v1/notifications?unread=true')).items.length === 0);
  const st = await api(maria, 'GET', '/api/v1/me/notification-settings');
  check('email settings per event type (default on)', st.items.length >= 5 && st.items.every((i) => i.email === true));

  console.log('\n5. delegate to alice: she opens the document through the workflow grant');
  await setClock(admin, { reset: true });
  const s2 = await seedSlaSetup(admin, alice, maria, bob, { no });
  const t3 = s2.task;
  check('a fresh run: on time again', t3.slaState === 'on_time' && t3.id !== t.id);
  check('alice cannot open the document yet', (await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}`)).status === 404);
  const del = await api(maria, 'POST', `/api/v1/tasks/${t3.id}/delegate`, { toUserId: alice.me.user.id, comment: 'please take this one' });
  check('delegated: the task is alice\'s', del.assignee.id === alice.me.user.id && del.delegatedFrom?.id === maria.me.user.id && !del.canComplete);
  check('it left maria\'s inbox and is in alice\'s', !(await mine(maria)).items.some((x) => x.id === t3.id) && (await mine(alice)).items.some((x) => x.id === t3.id));
  const open = await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}`);
  check('alice opens the document through the grant (read only)', open.status === 200 && open.json.rights.includes('readContent') && !open.json.rights.includes('editMeta'), JSON.stringify(open.json?.rights));
  const content = await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}/content?disposition=inline`);
  check('alice reads the content inline through the grant (the viewer; READ_CONTENT, no DOWNLOAD)', content.status === 200 || content.status === 206, String(content.status));
  check('downloading is not part of the grant', (await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}/content`)).status === 403);
  const page = await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}/pages/1`);
  check('alice gets the viewer pages through the grant (not 403/404)', page.status !== 403 && page.status !== 404, String(page.status));
  const found = (await api(alice, 'GET', `/api/v1/search?q=${encodeURIComponent(no)}`)).items.some((i) => i.document.id === s2.documentId);
  console.log(`  info search as alice ${found ? 'lists' : 'does not list'} the delegated document (known gap: search does not honour workflow grants)`);
  check('alice got a "delegated to you" notification', (await api(alice, 'GET', '/api/v1/notifications')).items.some((n) => n.eventType === 'task.delegated' && n.taskId === t3.id));
  check('maria cannot complete it any more', (await raw(maria, 'POST', `/api/v1/tasks/${t3.id}/complete`, { outcome: 'approve' })).status === 403);
  check('a delegation to oneself or an unknown user is refused', (await raw(alice, 'POST', `/api/v1/tasks/${t3.id}/delegate`, { toUserId: alice.me.user.id })).status === 422 && (await raw(alice, 'POST', `/api/v1/tasks/${t3.id}/delegate`, { toUserId: randomUUID() })).status === 400);
  await api(alice, 'POST', `/api/v1/tasks/${t3.id}/complete`, { outcome: 'approve', comment: 'fine' });
  check('completing ends the grant: alice no longer opens the document', (await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}`)).status === 404 && (await raw(alice, 'GET', `/api/v1/documents/${s2.documentId}/content?disposition=inline`)).status === 404);
  check('the document is Active', (await api(admin, 'GET', `/api/v1/documents/${s2.documentId}`)).status === 'active');
  const bulkDoc = await seedSlaSetup(admin, alice, maria, bob, { no });
  const bulk = await api(maria, 'POST', '/api/v1/tasks/bulk-complete', { taskIds: [bulkDoc.task.id, randomUUID()], outcome: 'approve', comment: 'bulk' });
  check('bulk approve: partial failure is reported per task', bulk.completed === 1 && bulk.failed === 1 && bulk.results[1].code === 'NOT_FOUND', JSON.stringify(bulk.results.map((r) => r.status)));

  console.log('\n6. isolation');
  check('another tenant gets 404 on delegate, notifications and the task', (await raw(gina, 'POST', `/api/v1/tasks/${t3.id}/delegate`, { toUserId: gina.me.user.id })).status === 404 && (await raw(gina, 'POST', `/api/v1/notifications/${esc.id}/read`)).status === 404 && (await raw(gina, 'GET', `/api/v1/tasks/${t3.id}`)).status === 404);
  // Leave the folder as found: this run's invoice goes to the Trash.
  const g = await raw(admin, 'GET', `/api/v1/documents/${s2.documentId}`);
  if (g.status === 200) await raw(admin, 'DELETE', `/api/v1/documents/${s2.documentId}`, undefined, { headers: { 'If-Match': g.headers.etag } });
  check('the dev clock needs a session', (await raw({ ...admin, cookie: '' }, 'POST', '/api/v1/dev/clock', { reset: true })).status === 401);
} catch (e) {
  console.error(`\n\x1b[31mphase 13 probe failed: ${e.message}\x1b[0m`);
  failures += 1;
} finally {
  if (admin) await setClock(admin, { reset: true }).catch(() => undefined);
}
process.exit(failures ? 1 : 0);
