#!/usr/bin/env node
/**
 * Phase 14 probe (`pnpm demo:verify 14`, T14.90) against the seeded stack (`pnpm demo:phase14`): the API side of docs/demo/phase-14.md.
 * It creates its own run-stamped folder (under Finance / Invoices 2026), invoices, schedule and hold, so the demo's data is not touched,
 * and cleans up (hold released, schedule unassigned and deleted, invoices trashed). The one declared record stays: a record is permanent.
 *
 *  1. retention: a schedule "PRB-<run>-7Y" (created, 7 years, destroy, approval) on the probe folder; the impact preview counts the probe
 *     invoices (and the Invoice template without changing it); the Records data of an invoice shows the schedule, its source (folder) and a
 *     due date 7 years after creation
 *  2. declare record: status Retained; check-out, rename, move, tags, delete answer 409 RECORD_FROZEN; the document and list items carry
 *     isRecord and actions.<action>.reason = RECORD_FROZEN
 *  3. legal hold "Case 2026-17 <run>" on the probe folder: held-items count; alice sees the documents but cannot delete them (409
 *     LEGAL_HOLD_ACTIVE naming the hold); a document added to the folder later is refused at once; DTOs carry holds[]
 *  4. release with a reason: alice can delete again; a record stays frozen
 *  5. other workspaces and users without the records permissions are refused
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
const etagOf = async (s, id) => `W/"${(await api(s, 'GET', `/api/v1/documents/${id}`)).rowVersion}"`;
const code = (r) => r.json?.code;

let admin;
let rita;
let alice;
const cleanup = { holds: [], schedule: null, assigned: [], docs: [] };
try {
  admin = await signIn('acme', 'admin');
  alice = await signIn('acme', 'alice');
  rita = await signIn('acme', 'rita');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  await makeRecordsManager(admin, rita);
  rita = await signIn('acme', 'rita'); // a fresh session picks the role up
  const finance = await financeFolder(admin);
  const parent = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
  const folder = await recordsFolder(admin, parent, `Probe ${RUN}`, alice.me.user.id, rita.me.user.id);
  const nos = [`INV-${RUN}`, `INV-${RUN}-1`, `INV-${RUN}-2`];
  const docs = [];
  for (const no of nos) docs.push(await activeInvoice(admin, folder, no));
  cleanup.docs.push(...docs);

  console.log(`\n1. retention schedule PRB-${RUN}-7Y on the probe folder`);
  const sched = await api(rita, 'POST', '/api/v1/retention-schedules', { code: `PRB-${RUN}-7Y`, name: `Probe ${RUN}, invoices 7 years`, trigger: 'created', period: 'P7Y', action: 'destroy', approvalRequired: true });
  cleanup.schedule = sched.id;
  check('the schedule is created with period P7Y, destroy, approval required', sched.period === 'P7Y' && sched.action === 'destroy' && sched.approvalRequired === true && sched.periodParts.years === 7);
  const dup = await raw(rita, 'POST', '/api/v1/retention-schedules', { code: `prb-${RUN}-7y`, name: 'dup', trigger: 'created', period: 'P1Y', action: 'review' });
  check('a second schedule with the same code is refused (409 NAME_CONFLICT)', dup.status === 409 && code(dup) === 'NAME_CONFLICT');
  const pre = await api(rita, 'GET', `/api/v1/documents/${docs[0]}/records`);
  const tpl = (await api(rita, 'GET', '/api/v1/templates?limit=100')).items.find((t) => t.key === 'invoice');
  const tplImpact = tpl && (await api(rita, 'POST', `/api/v1/retention-schedules/${sched.id}/impact`, { targetType: 'template', targetId: tpl.id }));
  check('the impact preview on the Invoice template counts the invoices ("affects N documents")', !!tplImpact && tplImpact.affected >= docs.length, tplImpact && `affects ${tplImpact.affected} of ${tplImpact.inScope}`);
  const impact = await api(rita, 'POST', `/api/v1/retention-schedules/${sched.id}/impact`, { targetType: 'folder', targetId: folder.id });
  check('the impact preview on the probe folder: 3 documents, a sample of 3', impact.affected === docs.length && impact.sample.length === docs.length && impact.overridden === 0, JSON.stringify({ affected: impact.affected, sample: impact.sample.length }));
  const before = await api(rita, 'GET', `/api/v1/documents/${docs[0]}/records`);
  // (The Invoice template may already carry a schedule, e.g. after the browser demo: compare before and after the previews.)
  check('nothing was written by the preview', JSON.stringify(before.retention) === JSON.stringify(pre.retention) && before.retention?.schedule?.id !== sched.id);
  const assigned = await api(rita, 'POST', `/api/v1/retention-schedules/${sched.id}/assignments`, { targetType: 'folder', targetId: folder.id });
  cleanup.assigned.push({ type: 'folder', id: folder.id });
  check('assigning the folder recomputes the documents', assigned.recomputeQueued === false);
  const rec = await api(rita, 'GET', `/api/v1/documents/${docs[0]}/records`);
  const doc0 = await api(rita, 'GET', `/api/v1/documents/${docs[0]}`);
  const plus7 = new Date(doc0.createdAt);
  plus7.setUTCFullYear(plus7.getUTCFullYear() + 7);
  const dueYears = rec.retention && new Date(rec.retention.dueAt).getTime() === plus7.getTime() ? 7 : null;
  check('the Records data shows INV-7Y-like schedule, source folder and a due date exactly 7 years after creation', rec.retention?.schedule.code === `PRB-${RUN}-7Y` && rec.retention.source.type === 'folder' && dueYears === 7, JSON.stringify(rec.retention && { code: rec.retention.schedule.code, source: rec.retention.source.type, due: rec.retention.dueAt }));
  check('alice (no records permission) cannot manage schedules (403)', (await raw(alice, 'GET', '/api/v1/retention-schedules')).status === 403);

  console.log('\n2. declare record');
  const target = docs[0];
  const bobTry = await raw(await signIn('acme', 'bob'), 'POST', `/api/v1/documents/${target}/declare-record`, {});
  check('a user without manageRecords on the document cannot declare (403/404)', bobTry.status === 403 || bobTry.status === 404, String(bobTry.status));
  alice = await signIn('acme', 'alice');
  const declared = await raw(rita, 'POST', `/api/v1/documents/${target}/declare-record`, { reason: 'probe' });
  check('declare-record answers 200 with status retained and isRecord', declared.status === 200 && declared.json.status === 'retained' && declared.json.isRecord === true, `${declared.status} ${declared.json?.status}`);
  check('the document says why Check out and Edit are disabled: RECORD_FROZEN', declared.json?.actions?.checkOut?.reason?.code === 'RECORD_FROZEN' && declared.json.actions.editContent.allowed === false);
  const frozen = [
    ['checkout', await raw(alice, 'POST', `/api/v1/documents/${target}/checkout`)],
    ['rename', await raw(alice, 'PATCH', `/api/v1/documents/${target}`, { name: 'renamed.pdf' }, { headers: { 'If-Match': await etagOf(alice, target) } })],
    ['move', await raw(alice, 'POST', `/api/v1/documents/${target}/move`, { targetFolderId: parent.id }, { headers: { 'If-Match': await etagOf(alice, target) } })],
    ['tags', await raw(alice, 'PUT', `/api/v1/documents/${target}/tags`, { tags: ['probe'] })],
    ['delete', await raw(alice, 'DELETE', `/api/v1/documents/${target}`, undefined, { headers: { 'If-Match': await etagOf(alice, target) } })],
  ];
  for (const [what, r] of frozen) check(`${what} on a record: 409 RECORD_FROZEN`, r.status === 409 && code(r) === 'RECORD_FROZEN', `${r.status} ${code(r)}`);
  const redact = await raw(alice, 'POST', `/api/v1/documents/${target}/annotations`, { type: 'redaction', geometry: { page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, payload: { reasonCode: 'pii' } });
  check('a redaction mark on a record: 409 RECORD_FROZEN', redact.status === 409 && code(redact) === 'RECORD_FROZEN', `${redact.status} ${code(redact)}`);
  const list = (await api(alice, 'GET', `/api/v1/folders/${folder.id}/children?limit=50`)).items.find((i) => i.id === target);
  check('the list item carries isRecord and the delete reason', list?.isRecord === true && list.actions?.delete?.reason?.code === 'RECORD_FROZEN');
  check('declaring twice is idempotent', (await raw(rita, 'POST', `/api/v1/documents/${target}/declare-record`, {})).status === 200);

  console.log(`\n3. legal hold "Case 2026-17 ${RUN}" on the probe folder`);
  const holdName = `Case 2026-17 ${RUN}`;
  const hold = await api(rita, 'POST', '/api/v1/legal-holds', { name: holdName, description: 'probe', scope: { folders: [{ id: folder.id, recursive: true }] } });
  cleanup.holds.push(hold.id);
  check('the hold materialises the documents (held-items count)', hold.itemCount === docs.length, `itemCount ${hold.itemCount}`);
  const items = await api(rita, 'GET', `/api/v1/legal-holds/${hold.id}/items`);
  check('held items: all three, none hidden', items.total === docs.length && items.items.length === docs.length && items.hidden === 0);
  const held = docs[1];
  const dto = await api(alice, 'GET', `/api/v1/documents/${held}`);
  check('alice sees the document with holds[] and delete disabled with the hold name', dto.legalHold === true && dto.holds[0]?.name === holdName && dto.actions.delete.reason?.code === 'LEGAL_HOLD_ACTIVE' && dto.actions.delete.reason.holds[0].id === hold.id);
  const del = await raw(alice, 'DELETE', `/api/v1/documents/${held}`, undefined, { headers: { 'If-Match': await etagOf(alice, held) } });
  check('alice deleting a held document: 409 LEGAL_HOLD_ACTIVE naming the hold', del.status === 409 && code(del) === 'LEGAL_HOLD_ACTIVE' && del.json.holds?.[0]?.name === holdName, `${del.status} ${code(del)}`);
  const late = await activeInvoice(admin, folder, `INV-${RUN}-3`);
  cleanup.docs.push(late);
  const lateDel = await raw(alice, 'DELETE', `/api/v1/documents/${late}`, undefined, { headers: { 'If-Match': await etagOf(alice, late) } });
  check('a document added to the folder after the hold is refused at once', lateDel.status === 409 && code(lateDel) === 'LEGAL_HOLD_ACTIVE', `${lateDel.status} ${code(lateDel)}`);
  // The worker: the `records` consumer adds it to the held items within seconds, and the new document got the folder's schedule.
  let lateHeld = false;
  for (let i = 0; i < 30 && !lateHeld; i++) {
    lateHeld = (await api(rita, 'GET', `/api/v1/legal-holds/${hold.id}/items?limit=50`)).items.some((x) => (x.document?.id ?? x.documentId ?? x.id) === late);
    if (!lateHeld) await new Promise((r) => setTimeout(r, 1000));
  }
  check('the worker adds the late document to the held items (records consumer)', lateHeld);
  const rec2 = await api(rita, 'POST', `/api/v1/legal-holds/${hold.id}/reconcile`, {});
  check('reconcile now: the held items include the late document', rec2.items === docs.length + 1, `items ${rec2.items}`);
  const lateRec = await api(rita, 'GET', `/api/v1/documents/${late}/records`);
  check('a document filed after the assignment gets the folder schedule', lateRec.retention?.schedule.code === `PRB-${RUN}-7Y`, lateRec.retention?.schedule.code ?? 'none');
  const row = (await api(alice, 'GET', `/api/v1/folders/${folder.id}/children?limit=50`)).items.find((i) => i.id === held);
  check('the folder list item carries legalHold and holds[]', row?.legalHold === true && row.holds?.[0]?.name === holdName);
  const holds = await api(rita, 'GET', '/api/v1/legal-holds?status=active&limit=50');
  check('GET /legal-holds lists it', holds.items.some((h) => h.id === hold.id));
  check('alice cannot list or create holds (403)', (await raw(alice, 'GET', '/api/v1/legal-holds')).status === 403 && (await raw(alice, 'POST', '/api/v1/legal-holds', { name: 'x', scope: { documents: [held] } })).status === 403);

  console.log('\n4. release');
  const noReason = await raw(rita, 'POST', `/api/v1/legal-holds/${hold.id}/release`, {});
  check('release needs a reason (400)', noReason.status === 400);
  const rel = await api(rita, 'POST', `/api/v1/legal-holds/${hold.id}/release`, { reason: 'probe finished' });
  check('release is audited with its reason', rel.status === 'released' && rel.releaseReason === 'probe finished');
  const after = await raw(alice, 'DELETE', `/api/v1/documents/${held}`, undefined, { headers: { 'If-Match': await etagOf(alice, held) } });
  check('alice can delete the formerly held document', after.status === 200, `${after.status}`);
  const stillRecord = await raw(alice, 'DELETE', `/api/v1/documents/${target}`, undefined, { headers: { 'If-Match': await etagOf(alice, target) } });
  check('the record stays frozen after the release (409 RECORD_FROZEN)', stillRecord.status === 409 && code(stillRecord) === 'RECORD_FROZEN');

  console.log('\n5. isolation');
  for (const path of [`/api/v1/retention-schedules/${sched.id}`, `/api/v1/legal-holds/${hold.id}`, `/api/v1/legal-holds/${hold.id}/items`, `/api/v1/documents/${target}/records`]) {
    const r = await raw(gina, 'GET', path);
    check(`globex GET ${path.replace(/[0-9a-f-]{36}/g, '{id}')}`, r.status === 403 || r.status === 404, String(r.status));
  }
  check('a random id is not found', (await raw(rita, 'GET', `/api/v1/legal-holds/${randomUUID()}`)).status === 404);
} catch (e) {
  check('probe crashed', false, e instanceof Error ? e.message : String(e));
} finally {
  console.log('\ncleanup');
  try {
    for (const id of cleanup.holds) {
      const h = await raw(rita, 'GET', `/api/v1/legal-holds/${id}`);
      if (h.json?.status === 'active') await raw(rita, 'POST', `/api/v1/legal-holds/${id}/release`, { reason: 'probe cleanup' });
    }
    for (const a of cleanup.assigned) await raw(rita, 'DELETE', `/api/v1/retention-schedules/${cleanup.schedule}/assignments/${a.type}/${a.id}`);
    if (cleanup.schedule) await raw(rita, 'DELETE', `/api/v1/retention-schedules/${cleanup.schedule}`);
    for (const id of cleanup.docs) {
      const d = await raw(alice, 'GET', `/api/v1/documents/${id}`);
      if (d.status === 200 && d.json.status !== 'trashed' && !d.json.isRecord) await raw(alice, 'DELETE', `/api/v1/documents/${id}`, undefined, { headers: { 'If-Match': `W/"${d.json.rowVersion}"` } });
    }
  } catch (e) {
    console.log(`  cleanup: ${e instanceof Error ? e.message : e}`);
  }
}
console.log(failures ? `\nPhase 14 probe: ${failures} FAILED` : '\nPhase 14 probe: all checks passed');
process.exit(failures ? 1 : 0);
