#!/usr/bin/env node
/**
 * Phase 15 probe (`pnpm demo:verify 15`, T15.90) against the seeded stack (`pnpm demo:phase15`): the API side of docs/demo/phase-15.md.
 * It creates its own run-stamped folder (under Finance / Invoices 2026), invoices, schedule (1 day, so the clock only has to move +2d) and hold,
 * so the demo's data is not touched, moves the workspace clock to +2d and resets it at the end (an `+8y` you set for the browser demo is reset too).
 * Needs the dev routes (api and worker with DEV_CLOCK=1, as in the demo compose).
 *
 *  1. due list: two invoices past their date, the held one listed as excluded with "Case 2026-17 <run>"; the dry-run sweep reports the same
 *  2. batch: create (the held document is skipped), approve with a wrong confirmation (422), with the batch code; the worker runs it to done
 *  3. a disposed document: status disposed, stub, certificate PDF, content gone (410), every action disabled with DISPOSED; the dev GC
 *     (`pnpm demo:gc --grace=0` is this call) removes the freed blobs and keeps the blob of the held invoice
 *  4. release the hold, sweep again: the document is in the due list
 *  5. audrey: audit filter actor = rita, action = document.disposed; CSV export (202, job, download) with the same rows; verify chain
 *  6. other workspaces and users without the permissions are refused
 */
import { randomUUID } from 'node:crypto';
import { api, raw, signIn } from './session.mjs';
import { activeInvoice, financeFolder, makeRecordsManager, recordsFolder } from './phase14.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
// 6000-9999: the seeded invoices use INV-2603.., INV-4471 and INV-5000..INV-5288 (a same invoice number sends the ingest to review).
const RUN = String(6000 + Math.floor(Math.random() * 4000));
const code = (r) => r.json?.code;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 90_000, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

let admin;
let rita;
let alice;
const cleanup = { holds: [], schedule: null, assigned: [], docs: [], clock: false };
try {
  admin = await signIn('acme', 'admin');
  alice = await signIn('acme', 'alice');
  rita = await signIn('acme', 'rita');
  const audrey = await signIn('acme', 'audrey');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  await makeRecordsManager(admin, rita);
  rita = await signIn('acme', 'rita'); // a fresh session picks the role up
  const finance = await financeFolder(admin);
  const parent = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
  const folder = await recordsFolder(admin, parent, `Probe15 ${RUN}`, alice.me.user.id, rita.me.user.id);
  const nos = [`INV-${RUN}A`, `INV-${RUN}B`, `INV-${RUN}C`];
  const docs = [];
  for (const no of nos) docs.push(await activeInvoice(admin, folder, no));
  cleanup.docs.push(...docs);
  const [dueA, dueB, heldDoc] = docs;

  const sched = await api(rita, 'POST', '/api/v1/retention-schedules', { code: `PRB15-${RUN}-1D`, name: `Probe15 ${RUN}, one day`, trigger: 'created', period: 'P1D', action: 'destroy', approvalRequired: true });
  cleanup.schedule = sched.id;
  await api(rita, 'POST', `/api/v1/retention-schedules/${sched.id}/assignments`, { targetType: 'folder', targetId: folder.id });
  cleanup.assigned.push({ type: 'folder', id: folder.id });
  const holdName = `Case 2026-17 ${RUN}`;
  const hold = await api(rita, 'POST', '/api/v1/legal-holds', { name: holdName, scope: { documents: [heldDoc] } });
  cleanup.holds.push(hold.id);

  console.log('\n1. due list after the clock moves');
  const before = await api(rita, 'GET', `/api/v1/retention/due?q=${RUN}`);
  check('nothing of the probe is due yet', before.items.length === 0);
  const clock = await raw(admin, 'POST', '/api/v1/dev/clock', { offset: '+2d' });
  cleanup.clock = true;
  check('the dev clock moves to +2d (api started with DEV_CLOCK=1)', clock.status === 200, String(clock.status));
  const due = await api(rita, 'GET', `/api/v1/retention/due?q=${RUN}&limit=50`);
  const byId = Object.fromEntries(due.items.map((i) => [i.documentId, i]));
  check('the two unheld invoices are due', !!byId[dueA] && !!byId[dueB] && byId[dueA].excluded === null && byId[dueA].scheduleCode === `PRB15-${RUN}-1D`, `${due.items.length} items`);
  check('the held invoice is listed as excluded with the hold name', byId[heldDoc]?.held === true && byId[heldDoc].excluded?.code === 'LEGAL_HOLD_ACTIVE' && byId[heldDoc].holds[0]?.name === holdName);
  check('every row carries schedule code, due date and trigger date', due.items.every((i) => i.dueAt && i.startAt && i.scheduleCode && typeof i.isRecord === 'boolean'));
  check('totals count the whole due set', due.totals.due >= 3 && due.totals.held >= 1 && due.totals.eligible >= 2, JSON.stringify(due.totals));
  const dry = await api(rita, 'POST', '/api/v1/retention/sweep', { dryRun: true });
  check('the dry-run sweep reports held and eligible documents and writes nothing', dry.dryRun === true && dry.held >= 1 && dry.eligible >= 2 && dry.batchId === null && dry.cap >= 1, JSON.stringify({ eligible: dry.eligible, held: dry.held, cap: dry.cap }));
  check('alice (no records permission) cannot see the due list (403)', (await raw(alice, 'GET', '/api/v1/retention/due')).status === 403);

  console.log('\n2. batch, typed approval, executor');
  const made = await raw(rita, 'POST', '/api/v1/dispositions', { documentIds: [dueA, dueB, heldDoc] });
  check('the batch is created pending approval with the two eligible documents', made.status === 201 && made.json.status === 'pending_approval' && made.json.itemCount === 2, `${made.status} ${made.json?.status}`);
  check('the held document is skipped with LEGAL_HOLD_ACTIVE', made.json?.skipped?.[0]?.documentId === heldDoc && made.json.skipped[0].reason.code === 'LEGAL_HOLD_ACTIVE');
  const batch = made.json;
  const wrong = await raw(rita, 'POST', `/api/v1/dispositions/${batch.id}/approve`, { confirm: 'approve' });
  check('a wrong confirmation is refused (422 CONFIRMATION_MISMATCH)', wrong.status === 422 && code(wrong) === 'CONFIRMATION_MISMATCH', `${wrong.status} ${code(wrong)}`);
  check('alice cannot approve (403)', (await raw(alice, 'POST', `/api/v1/dispositions/${batch.id}/approve`, { confirm: batch.code })).status === 403);
  const ok = await raw(rita, 'POST', `/api/v1/dispositions/${batch.id}/approve`, { confirm: batch.code });
  check('typing the batch code approves it', ok.status === 200 && ok.json.status === 'approved' && ok.json.approvedBy?.displayName, `${ok.status} ${ok.json?.status}`);
  const done = await until(async () => {
    const b = await api(rita, 'GET', `/api/v1/dispositions/${batch.id}`);
    return b.status === 'done' || b.status === 'partially_failed' ? b : null;
  });
  check('the worker executes it: approved, executing, done', done?.status === 'done' && done.counts.done === 2, done ? `${done.status} ${JSON.stringify(done.counts)}` : 'timed out (is the worker running with the new code?)');
  const kinds = (done?.log ?? []).map((l) => l.kind);
  check('the log says who, when, what', ['created', 'approved', 'executing', 'item_done', 'done'].every((k) => kinds.includes(k)) && done.log.every((l) => l.at), kinds.join(','));
  const batches = await api(rita, 'GET', '/api/v1/dispositions?limit=5');
  check('GET /dispositions lists it', batches.items.some((b) => b.id === batch.id));

  console.log('\n3. a disposed document, and the GC');
  const d = await api(alice, 'GET', `/api/v1/documents/${dueA}`);
  check('the document is disposed, read-only, every action disabled with DISPOSED', d.status === 'disposed' && Object.values(d.actions).every((a) => a.allowed === false && a.reason?.code === 'DISPOSED') && d.rights.join() === 'readMeta', `${d.status}`);
  const stub = await raw(alice, 'GET', `/api/v1/documents/${dueA}/disposition`);
  check('the stub shows name, schedule, disposal date and batch', stub.status === 200 && stub.json.scheduleCode === `PRB15-${RUN}-1D` && stub.json.batch.code === batch.code && !!stub.json.disposedAt && stub.json.versionCount === 1, `${stub.status}`);
  const cert = await raw(alice, 'GET', `/api/v1/documents/${dueA}/disposition-certificate`);
  check('the certificate of destruction is a PDF', cert.status === 200 && String(cert.headers['content-type']).includes('application/pdf') && cert.body.startsWith('%PDF'), `${cert.status}`);
  check('the content is gone (410 DISPOSED)', (await raw(alice, 'GET', `/api/v1/documents/${dueA}/content`)).status === 410);
  check('it cannot be deleted or restored (410 DISPOSED)', (await raw(alice, 'DELETE', `/api/v1/documents/${dueA}`, undefined, { headers: { 'If-Match': `W/"${d.rowVersion}"` } })).status === 410);
  const kids = (await api(alice, 'GET', `/api/v1/folders/${folder.id}/children?limit=50`)).items;
  check('the stub stays in its folder', kids.find((k) => k.id === dueA)?.status === 'disposed');
  const search = await api(alice, 'GET', `/api/v1/search?q=${encodeURIComponent(`INV-${RUN}A`)}&limit=10`);
  check('a disposed document is not in the search results', !(search.items ?? search.hits ?? []).some((h) => (h.document?.id ?? h.id) === dueA));
  const gc = await raw(admin, 'POST', '/api/v1/dev/gc', { graceHours: 0 });
  check('the dev GC (pnpm demo:gc --grace=0) runs and deletes the freed blobs', gc.status === 200 && gc.json.status === 'ok' && gc.json.deleted >= 2, gc.status === 200 ? JSON.stringify(gc.json) : String(gc.status));
  check('it keeps what a live document still references, the held invoice included', gc.json?.skippedHeld >= 1 && gc.json.skippedShared >= 1, gc.status === 200 ? `shared ${gc.json.skippedShared}, held ${gc.json.skippedHeld}` : '');
  check('the held invoice still opens its content', (await raw(alice, 'GET', `/api/v1/documents/${heldDoc}/content`, undefined, { headers: { Range: 'bytes=0-9' } })).status < 400);

  console.log('\n4. release the hold, sweep again');
  const rel = await api(rita, 'POST', `/api/v1/legal-holds/${hold.id}/release`, { reason: 'probe: case closed' });
  check('the hold is released with its reason', rel.status === 'released');
  const sweep = await api(rita, 'POST', '/api/v1/retention/sweep', {});
  check('the sweep no longer excludes it', sweep.excluded.every((e) => e.documentId !== heldDoc), `eligible ${sweep.eligible}`);
  const again = await api(rita, 'GET', `/api/v1/retention/due?q=${RUN}&state=eligible`);
  check('the formerly held invoice is now in the due list, eligible', again.items.some((i) => i.documentId === heldDoc && i.excluded === null));

  console.log('\n5. audit explorer as audrey');
  const aud = await api(audrey, 'GET', `/api/v1/audit?actorId=${rita.me.user.id}&action=document.disposed&limit=200`);
  check('filter actor = rita, action = document.disposed finds the two disposals', [dueA, dueB].every((id) => aud.items.some((e) => e.documentId === id)) && aud.items.every((e) => e.action === 'document.disposed' && e.actor.id === rita.me.user.id), `${aud.items.length} events`);
  const accepted = await raw(audrey, 'GET', `/api/v1/audit/export?actorId=${rita.me.user.id}&action=document.disposed`);
  check('the export answers 202 with a job', accepted.status === 202 && !!accepted.json?.id, String(accepted.status));
  const exp = await until(async () => {
    const e = await api(audrey, 'GET', accepted.json.statusUrl);
    return e.status === 'done' || e.status === 'failed' ? e : null;
  }, 60_000);
  check('the export job finishes', exp?.status === 'done', exp ? exp.status : 'timed out (is the worker running?)');
  const csv = exp ? await raw(audrey, 'GET', exp.downloadUrl) : null;
  const lines = csv ? csv.body.replace(/^\uFEFF/, '').trim().split(/\r?\n/) : [];
  check('the CSV has the header and exactly the filtered rows', lines.length - 1 === exp?.rowCount && lines.length - 1 === aud.items.length && lines.slice(1).every((l) => l.includes(',document.disposed,')), `${lines.length - 1} rows vs ${aud.items.length} listed`);
  check('rita cannot export (403)', (await raw(rita, 'GET', '/api/v1/audit/export')).status === 403);
  // The sealer runs every few seconds: wait until the disposals are sealed, then the whole chain is verified.
  const verified = await until(async () => {
    const v = await api(audrey, 'GET', '/api/v1/audit/verify');
    return v.unsealed === 0 ? v : null;
  }, 45_000, 3000);
  const v = verified ?? (await api(audrey, 'GET', '/api/v1/audit/verify'));
  check('Verify chain reports OK', v.ok === true && v.checked > 0 && v.firstBadSeq === null, `checked ${v.checked}, unsealed ${v.unsealed}`);

  console.log('\n6. isolation and permissions');
  for (const path of [`/api/v1/dispositions/${batch.id}`, `/api/v1/dispositions/${batch.id}/items`, `/api/v1/documents/${dueA}/disposition`, `/api/v1/documents/${dueA}/disposition-certificate`]) {
    const r = await raw(gina, 'GET', path);
    check(`globex GET ${path.replace(/[0-9a-f-]{36}/g, '{id}')}`, r.status === 403 || r.status === 404, String(r.status));
  }
  check('a random batch id is not found', (await raw(rita, 'GET', `/api/v1/dispositions/${randomUUID()}`)).status === 404);
  check('admin has neither records.manage nor records.dispose_approve (separation of duties): 403', (await raw(admin, 'GET', '/api/v1/dispositions')).status === 403);
} catch (e) {
  check('probe crashed', false, e instanceof Error ? e.message : String(e));
} finally {
  console.log('\ncleanup');
  try {
    if (cleanup.clock) await raw(admin, 'POST', '/api/v1/dev/clock', { reset: true });
    for (const id of cleanup.holds) {
      const h = await raw(rita, 'GET', `/api/v1/legal-holds/${id}`);
      if (h.json?.status === 'active') await raw(rita, 'POST', `/api/v1/legal-holds/${id}/release`, { reason: 'probe cleanup' });
    }
    for (const id of cleanup.docs) {
      const doc = await raw(alice, 'GET', `/api/v1/documents/${id}`);
      if (doc.status === 200 && !['trashed', 'disposed'].includes(doc.json.status) && !doc.json.isRecord) await raw(alice, 'DELETE', `/api/v1/documents/${id}`, undefined, { headers: { 'If-Match': `W/"${doc.json.rowVersion}"` } });
    }
    for (const a of cleanup.assigned) await raw(rita, 'DELETE', `/api/v1/retention-schedules/${cleanup.schedule}/assignments/${a.type}/${a.id}`);
    // The schedule stays when documents were disposed under it (their stub names it); deleting is best effort.
    if (cleanup.schedule) await raw(rita, 'DELETE', `/api/v1/retention-schedules/${cleanup.schedule}`);
  } catch (e) {
    console.log(`  cleanup: ${e instanceof Error ? e.message : e}`);
  }
}
console.log(failures ? `\nPhase 15 probe: ${failures} FAILED` : '\nPhase 15 probe: all checks passed');
process.exit(failures ? 1 : 0);
