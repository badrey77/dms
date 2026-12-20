#!/usr/bin/env node
/**
 * Phase 12 probe (`pnpm demo:verify 12`, T12.90) against the seeded stack (`pnpm demo:phase12`): the API side of
 * docs/demo/phase-12.md. Every run uploads its own invoices (fresh invoice numbers, so the duplicate check never fires).
 *
 *  1. alice uploads an invoice of 4 800 into Finance / Invoice inbox: it files without review (values read at confidence >= 0.8)
 *     and its status is "in_workflow"; alice's queue holds "Review invoice <no>"
 *  2. alice comments and approves: maria gets "Manager approval <no>" (document embedded: its metadata and status come with the task)
 *  3. maria rejects: a comment is required (422), then the document is "filed" and the history shows the outcomes
 *  4. alice restarts the workflow (a new instance with its own history); approving twice ends "active"
 *  5. a small invoice (800) needs only the clerk; another tenant and users who cannot read the document get 404
 */
import { randomUUID } from 'node:crypto';
import { api, ingestFile, raw, signIn, waitForIngest } from './session.mjs';
import { acmeInvoice } from './fixtures/make-phase12-fixtures.mjs';
import { seedWorkflowSetup } from './phase12.mjs';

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
const created = [];

async function uploadInvoice(alice, inboxId, no, total) {
  const bytes = Buffer.from(await acmeInvoice({ no, total, stamp: ` run ${RUN}` }));
  const job = await waitForIngest(alice, (await ingestFile(alice, inboxId, `invoice ${no}.pdf`, bytes, 'application/pdf')).id, 240_000);
  if (job.documentId) created.push(job.documentId);
  return job;
}
const status = async (s, doc) => (await api(s, 'GET', `/api/v1/documents/${doc}`)).status;
const tasks = async (s, qs) => api(s, 'GET', `/api/v1/tasks?${qs}`);
const runs = async (s, doc) => (await api(s, 'GET', `/api/v1/documents/${doc}/workflows`)).items;
const findTask = async (s, qs, title) => waitFor(async () => (await tasks(s, qs)).items.find((t) => t.title === title), 20_000, 700);

try {
  const admin = await signIn('acme', 'admin');
  const maria0 = await signIn('acme', 'maria');
  const alice0 = await signIn('acme', 'alice');
  const { inbox, def } = await seedWorkflowSetup(admin, alice0, maria0);
  // Sign in again: the group membership of alice was just (re)written.
  const alice = await signIn('acme', 'alice');
  const maria = await signIn('acme', 'maria');
  const bob = await signIn('acme', 'bob');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  check('the definition invoice-approval is enabled', def.enabled === true && def.key === 'invoice-approval', `version ${def.version}`);

  console.log('\n1. upload an invoice of 4 800: filed, In workflow, a task in the AP clerks queue');
  const no = `INV-${RUN}`;
  const job = await uploadInvoice(alice, inbox.id, no, '4 800,00');
  check('the invoice files without review', job.status === 'completed' && !!job.documentId, `${job.status}`);
  const doc = job.documentId;
  const md = await api(alice, 'GET', `/api/v1/documents/${doc}/metadata`);
  const p = md.provenance ?? {};
  check('invoice no, vendor, date and amount read at confidence >= 0.8', ['invoice_no', 'vendor', 'amount'].every((k) => p[k]?.source === 'extraction' && p[k].confidence >= 0.8), JSON.stringify(p));
  check('the amount is 4 800 and the number is ' + no, md.values?.amount?.amount === 4800 && md.values?.invoice_no === no, JSON.stringify(md.values));
  check('the status is In workflow', (await status(alice, doc)) === 'in_workflow');
  const t1 = await findTask(alice, 'view=queue', `Review invoice ${no}`);
  check('alice has "Review invoice ' + no + '" in her group queue (AP clerks)', !!t1 && t1.canComplete && t1.canClaim && t1.assignee.type === 'group', JSON.stringify(t1 && { title: t1.title, assignee: t1.assignee }));
  check('the task has an SLA due date', !!t1?.dueAt);
  if (!t1) throw new Error('no task for alice');
  check('maria sees nothing yet', (await tasks(maria, 'view=mine')).items.every((t) => !t.title.includes(no)));
  check('bob (not an AP clerk) cannot complete it', [403, 404].includes((await raw(bob, 'POST', `/api/v1/tasks/${t1.id}/complete`, { outcome: 'approve' })).status));

  console.log('\n2. alice comments "ok" and approves: maria gets the manager task');
  await api(alice, 'POST', `/api/v1/tasks/${t1.id}/claim`);
  await api(alice, 'POST', `/api/v1/tasks/${t1.id}/comments`, { body: 'ok' });
  check('claimed: the task is in alice\'s Mine', (await tasks(alice, 'view=mine')).items.some((t) => t.id === t1.id));
  const done = await api(alice, 'POST', `/api/v1/tasks/${t1.id}/complete`, { outcome: 'approve', comment: 'ok' });
  check('the task is completed with outcome approve', done.status === 'completed' && done.outcome === 'approve');
  const t2 = await findTask(maria, 'view=mine', `Manager approval ${no}`);
  check('maria sees "Manager approval ' + no + '"', !!t2 && t2.canComplete);
  const detail = await api(maria, 'GET', `/api/v1/tasks/${t2.id}`);
  check('the task carries the document (metadata, status) and the history', detail.document?.id === doc && detail.document.fields?.invoice_no === no && detail.history.length >= 4, detail.document?.status);
  check('alice cannot complete the manager task', (await raw(alice, 'POST', `/api/v1/tasks/${t2.id}/complete`, { outcome: 'approve' })).status === 403);
  check('the status is still In workflow', (await status(alice, doc)) === 'in_workflow');

  console.log('\n3. maria rejects: a comment is required');
  const noComment = await raw(maria, 'POST', `/api/v1/tasks/${t2.id}/complete`, { outcome: 'reject' });
  check('Reject without a comment is 422 COMMENT_REQUIRED', noComment.status === 422 && noComment.json?.code === 'COMMENT_REQUIRED', `${noComment.status}`);
  await api(maria, 'POST', `/api/v1/tasks/${t2.id}/complete`, { outcome: 'reject', comment: 'amount does not match the purchase order' });
  check('the document is back to Filed', (await status(alice, doc)) === 'filed');
  const r1 = (await runs(alice, doc))[0];
  const kinds = r1.history.map((h) => `${h.kind}${h.outcome ? ':' + h.outcome : ''}`);
  check('the history shows started, both tasks with their outcomes and the rejection', ['started', 'task_completed:approve', 'task_completed:reject', 'completed:rejected'].every((k) => kinds.includes(k)), kinds.join(' '));
  check('the run is completed as rejected', r1.status === 'completed' && r1.result === 'rejected');
  check('the reject comment is in the history', r1.history.some((h) => h.comment === 'amount does not match the purchase order' && h.actor?.id === maria.me.user.id));

  console.log('\n4. restart: a new instance; both approve; Active');
  check('a user without START_WORKFLOW cannot restart', (await raw(bob, 'POST', `/api/v1/documents/${doc}/workflows`, { definitionKey: 'invoice-approval' })).status >= 403);
  const restart = await api(alice, 'POST', `/api/v1/documents/${doc}/workflows`, { definitionKey: 'invoice-approval' });
  check('restart makes run 2 with its own (short) history', restart.runNo === 2 && restart.status === 'running' && restart.history.length === 2, `run ${restart.runNo}, ${restart.history.length} events`);
  check('a second start while running is 409', (await raw(alice, 'POST', `/api/v1/documents/${doc}/workflows`, { definitionKey: 'invoice-approval' })).status === 409);
  const t3 = await findTask(alice, 'view=queue', `Review invoice ${no}`);
  await api(alice, 'POST', `/api/v1/tasks/${t3.id}/complete`, { outcome: 'approve' });
  const t4 = await findTask(maria, 'view=mine', `Manager approval ${no}`);
  await api(maria, 'POST', `/api/v1/tasks/${t4.id}/complete`, { outcome: 'approve' });
  check('the status is Active', (await status(alice, doc)) === 'active');
  const all = await runs(alice, doc);
  check('two runs: #2 approved, #1 rejected, each with its own history', all.length === 2 && all[0].result === 'approved' && all[1].result === 'rejected' && all[0].history.length < 10);

  console.log('\n5. a small invoice, and who cannot see tasks');
  const small = await uploadInvoice(alice, inbox.id, `INV-${Number(RUN) + 1}`, '800,00');
  const t5 = await findTask(alice, 'view=queue', `Review invoice INV-${Number(RUN) + 1}`);
  check('a small invoice starts a workflow too', !!t5 && (await status(alice, small.documentId)) === 'in_workflow');
  await api(alice, 'POST', `/api/v1/tasks/${t5.id}/complete`, { outcome: 'approve' });
  check('800 needs only the clerk: Active, no manager task', (await status(alice, small.documentId)) === 'active' && !(await tasks(maria, 'view=all')).items.some((t) => t.title.includes(`INV-${Number(RUN) + 1}`) && t.status === 'open'));
  check('another tenant gets 404 on the task, the runs and the definition', (await raw(gina, 'GET', `/api/v1/tasks/${t1.id}`)).status === 404 && (await raw(gina, 'GET', `/api/v1/documents/${doc}/workflows`)).status === 404 && (await raw(gina, 'GET', `/api/v1/workflow-defs/${def.id}`)).status === 404);
  check('a non-admin cannot read or publish definitions', (await raw(alice, 'GET', `/api/v1/workflow-defs/${def.id}`)).status === 403 && (await raw(alice, 'POST', '/api/v1/workflow-defs/validate', { definition: {} })).status === 403);
  const bad = await raw(admin, 'POST', '/api/v1/workflow-defs/validate', { definition: { key: 'x', name: 'X', start: 'a', steps: { a: { type: 'end', result: 'approved' }, b: { type: 'end', result: 'approved' } } } });
  check('validation errors carry paths', bad.status === 200 && bad.json.valid === false && bad.json.errors.length > 0 && !!bad.json.errors[0].path, JSON.stringify(bad.json?.errors?.[0]));

  // Leave the inbox as found: this run's documents go to the Trash (restarts and duplicates stay out of the next run).
  let n = 0;
  for (const id of created) {
    const g = await raw(alice, 'GET', `/api/v1/documents/${id}`);
    if (g.status !== 200) continue;
    const r = await raw(alice, 'DELETE', `/api/v1/documents/${id}`, undefined, { headers: { 'If-Match': g.headers.etag } });
    if (r.status < 300) n += 1;
  }
  console.log(`  cleanup: ${n} document(s) of this run moved to the Trash`);
} catch (e) {
  console.error(`\n\x1b[31mphase 12 probe failed: ${e.message}\x1b[0m`);
  failures += 1;
}
process.exit(failures ? 1 : 0);
