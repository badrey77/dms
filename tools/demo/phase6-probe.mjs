#!/usr/bin/env node
/**
 * Phase 6 probe (`pnpm demo:verify 6`, T6.90) against the seeded stack (`pnpm demo:phase6`): the automated version of
 * docs/demo/phase-6.md through the API. Annotations are created on a throw-away document and removed again; the
 * seeded "ACME INV-4471" is only read.
 *
 *  1. seed: INV-4471 has v1 and v2, page text with "Total" and an IBAN, alice can annotate and redact; 4 stamps
 *  2. annotations: highlight (with rects and quoted text), note, stamp; list order and ?type filter; edit with If-Match
 *     (428 / 412); delete; the Annotations list survives a reload
 *  3. redaction: stored pending with a reason code; a viewer (bob) cannot create one or any annotation, but can read
 *  4. versions: writes on v1 are 409 VERSION_NOT_CURRENT; v2 starts without annotations; version metadata (compare)
 *  5. stamps: admin CRUD, alice 403, gina has her own catalogue
 *  6. bulk operations: move 3 documents (+ 1 unknown id) -> per-item results; trash; only the requester reads
 *  7. cross-tenant: gina cannot touch acme's annotations or operations
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, ingestFile, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok === 'warn') console.log(`  \x1b[33mWARN\x1b[0m ${name}${detail ? `: ${detail}` : ''}`);
  else console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const geo = (page = 1, x = 0.1, y = 0.2, w = 0.3, h = 0.05) => ({ page, x, y, w, h });
const children = async (s, folderId) => (await api(s, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items;

async function waitOperation(session, id, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const op = await api(session, 'GET', `/api/v1/operations/${id}`);
    if (!['queued', 'running'].includes(op.status) || Date.now() > until) return op;
    await new Promise((r) => setTimeout(r, 500));
  }
}

const cleanup = [];
try {
  // One sign-in at a time: concurrent OIDC callbacks of one tenant sometimes fail.
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const bob = await signIn('acme', 'bob');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');

  console.log('\n1. seed');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = (await children(alice, root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  const invoices = finance && (await children(alice, finance.id)).find((i) => i.kind === 'folder' && i.name === 'Invoices 2026');
  const inv = invoices && (await children(alice, invoices.id)).find((i) => i.kind === 'document' && i.name === 'ACME INV-4471');
  check('"ACME INV-4471" exists', !!inv);
  if (!inv) throw new Error('run pnpm demo:phase6 first');
  const doc = await api(alice, 'GET', `/api/v1/documents/${inv.id}`);
  const versions = await api(alice, 'GET', `/api/v1/documents/${inv.id}/versions`);
  check('it has v1 and v2 (compare)', versions.items.length >= 2 && doc.currentVersion.versionNo >= 2, `current v${doc.currentVersion.versionNo}`);
  check('alice holds annotate and redact on it', doc.rights.includes('annotate') && doc.rights.includes('redact'));
  let text = '';
  for (let p = 1; p <= doc.currentVersion.pageCount; p += 1) text += `${(await raw(alice, 'GET', `/api/v1/documents/${inv.id}/pages/${p}/text`)).json?.text ?? ''}\n`;
  check('page text contains "Total" and an IBAN', /total/i.test(text) && /IBAN\s+FR76/.test(text));
  const stamps = (await api(alice, 'GET', '/api/v1/stamps')).items;
  check('stamps APPROVED, REJECTED, PAID, CONFIDENTIAL', ['APPROVED', 'REJECTED', 'PAID', 'CONFIDENTIAL'].every((l) => stamps.some((s) => s.label === l)), stamps.map((s) => s.label).join(', '));
  const bobDoc = await raw(bob, 'GET', `/api/v1/documents/${inv.id}`);
  check('bob (viewer on INV-4471) can read it', bobDoc.status === 200 && !bobDoc.json.rights.includes('annotate'), String(bobDoc.status));

  console.log('\n2. annotations on a throw-away document');
  const probeName = `_probe6-${Date.now()}.pdf`;
  const job = await ingestFile(alice, finance.id, probeName, readFileSync(`${fixtures}invoice-acme.pdf`), 'application/pdf');
  const probeId = (await waitForIngest(alice, job.id)).documentId;
  cleanup.push(probeId);
  const url = (id = '') => `/api/v1/documents/${probeId}/annotations${id ? `/${id}` : ''}`;
  const hl = await raw(alice, 'POST', url(), { type: 'highlight', geometry: { ...geo(3, 0.1, 0.5, 0.4, 0.04), rects: [{ x: 0.1, y: 0.5, w: 0.4, h: 0.02 }, { x: 0.1, y: 0.52, w: 0.2, h: 0.02 }] }, color: '#ffe98a', payload: { text: 'Total' } });
  check('highlight with rects and quoted text -> 201 with ETag', hl.status === 201 && !!hl.headers.etag && hl.json.geometry.rects.length === 2, String(hl.status));
  const note = await raw(alice, 'POST', url(), { type: 'note', geometry: geo(1, 0.6, 0.1, 0.05, 0.05), payload: { text: 'check VAT' } });
  check('note -> 201', note.status === 201, String(note.status));
  const st = await raw(alice, 'POST', url(), { type: 'stamp', geometry: geo(1, 0.6, 0.7, 0.2, 0.1), payload: { stampId: stamps.find((s) => s.label === 'APPROVED').id } });
  check('stamp APPROVED -> 201 with a label/colour snapshot', st.status === 201 && st.json.payload.label === 'APPROVED', String(st.status));
  check('a geometry outside the page is 400', (await raw(alice, 'POST', url(), { type: 'rectangle', geometry: geo(1, 0.9, 0.9, 0.3, 0.3) })).status === 400);
  const list = await api(alice, 'GET', url());
  check('list in reading order (page, then creation)', list.items.map((a) => `${a.page}:${a.type}`).join(',') === '1:note,1:stamp,3:highlight', list.items.map((a) => `${a.page}:${a.type}`).join(','));
  check('?type=note,stamp filters', (await api(alice, 'GET', `${url()}?type=note,stamp`)).items.length === 2);
  const noIfMatch = await raw(alice, 'PATCH', url(note.json.id), { payload: { text: 'check the VAT' } });
  check('PATCH without If-Match -> 428', noIfMatch.status === 428, String(noIfMatch.status));
  const stale = await raw(alice, 'PATCH', url(note.json.id), { payload: { text: 'x' } }, { headers: { 'If-Match': 'W/"9"' } });
  check('PATCH with a stale ETag -> 412', stale.status === 412, String(stale.status));
  const edited = await raw(alice, 'PATCH', url(note.json.id), { payload: { text: 'check the VAT' } }, { headers: { 'If-Match': note.headers.etag } });
  check('edit the note -> 200, new ETag', edited.status === 200 && edited.json.payload.text === 'check the VAT' && edited.headers.etag !== note.headers.etag, String(edited.status));
  check('delete the stamp -> 204', (await raw(alice, 'DELETE', url(st.json.id))).status === 204);
  check('the list now has the note and the highlight', (await api(alice, 'GET', url())).items.length === 2);

  console.log('\n3. redaction marks and rights');
  const red = await raw(alice, 'POST', url(), { type: 'redaction', geometry: geo(3, 0.1, 0.8, 0.5, 0.03), payload: { reasonCode: 'financial', comment: 'IBAN' } });
  check('redaction -> 201, status pending, reason code kept', red.status === 201 && red.json.status === 'pending' && red.json.payload.reasonCode === 'financial', String(red.status));
  check('a redaction without a reason is 400', (await raw(alice, 'POST', url(), { type: 'redaction', geometry: geo(1), payload: {} })).status === 400);
  check('GET ?type=redaction lists it', (await api(alice, 'GET', `${url()}?type=redaction`)).items.length === 1);
  const bobList = await raw(bob, 'GET', `/api/v1/documents/${inv.id}/annotations`);
  check('bob (viewer) can read the annotations of INV-4471', bobList.status === 200, String(bobList.status));
  check('bob cannot annotate INV-4471 (403)', (await raw(bob, 'POST', `/api/v1/documents/${inv.id}/annotations`, { type: 'rectangle', geometry: geo(1) })).status === 403);
  check('bob cannot redact INV-4471 (403)', (await raw(bob, 'POST', `/api/v1/documents/${inv.id}/annotations`, { type: 'redaction', geometry: geo(1), payload: { reasonCode: 'pii' } })).status === 403);

  console.log('\n4. versions');
  const cur = await api(alice, 'GET', `/api/v1/documents/${inv.id}/annotations`);
  check('the list reports the current version', cur.isCurrent === true && cur.versionNo === doc.currentVersion.versionNo, `v${cur.versionNo}`);
  const old = await api(alice, 'GET', `/api/v1/documents/${inv.id}/annotations?version=1`);
  check('?version=1 is readable and not current', old.versionNo === 1 && old.isCurrent === false);
  const w = await raw(alice, 'POST', `/api/v1/documents/${inv.id}/annotations?version=1`, { type: 'rectangle', geometry: geo(1) });
  check('writing on v1 is 409 VERSION_NOT_CURRENT', w.status === 409 && w.json?.code === 'VERSION_NOT_CURRENT', `${w.status} ${w.json?.code}`);
  for (const v of [1, 2]) {
    const m = await raw(alice, 'GET', `/api/v1/documents/${inv.id}/versions/${v}/metadata`);
    check(`GET versions/${v}/metadata (compare) -> 200 reconstructed`, m.status === 200 && m.json.versionNo === v && m.json.reconstructed === true, String(m.status));
  }
  check('an unknown version is 404', (await raw(alice, 'GET', `/api/v1/documents/${inv.id}/versions/99/metadata`)).status === 404);

  console.log('\n5. stamp catalogue');
  const label = `PROBE ${randomUUID().slice(0, 6)}`;
  check('alice cannot create a stamp (403)', (await raw(alice, 'POST', '/api/v1/stamps', { label, color: '#123456' })).status === 403);
  const created = await raw(admin, 'POST', '/api/v1/stamps', { label, color: '#123456' });
  check('admin creates a stamp -> 201', created.status === 201, String(created.status));
  check('a duplicate label (any case) is 409', (await raw(admin, 'POST', '/api/v1/stamps', { label: label.toLowerCase(), color: '#123456' })).status === 409);
  if (created.status === 201) {
    const upd = await raw(admin, 'PATCH', `/api/v1/stamps/${created.json.id}`, { color: '#654321' }, { headers: { 'If-Match': created.headers.etag } });
    check('admin changes its colour (If-Match) -> 200', upd.status === 200 && upd.json.color === '#654321', String(upd.status));
    check('alice sees it in the catalogue', (await api(alice, 'GET', '/api/v1/stamps')).items.some((s) => s.id === created.json.id));
    check('admin deletes it -> 204', (await raw(admin, 'DELETE', `/api/v1/stamps/${created.json.id}`)).status === 204);
  }
  const ginaStamps = (await api(gina, 'GET', '/api/v1/stamps')).items;
  check('gina (globex) has her own four stamps, none of acme', ginaStamps.length >= 4 && !ginaStamps.some((s) => stamps.some((x) => x.id === s.id)), `${ginaStamps.length}`);

  console.log('\n6. bulk operations');
  const archive = (await children(alice, finance.id)).find((i) => i.kind === 'folder' && i.name === 'Archive 2026');
  if (!archive) check('"Finance / Archive 2026" exists (demo:phase6 seed)', false);
  else {
    const batch = [];
    for (let i = 0; i < 3; i += 1) {
      const j = await ingestFile(alice, finance.id, `_probe6-bulk-${Date.now()}-${i}.pdf`, readFileSync(`${fixtures}invoice-acme.pdf`), 'application/pdf');
      const id = (await waitForIngest(alice, j.id)).documentId;
      cleanup.push(id);
      batch.push(id);
    }
    const unknown = randomUUID();
    const bad = await raw(alice, 'POST', '/api/v1/operations', { type: 'move', documentIds: batch });
    check('a move without targetFolderId is 400', bad.status === 400, String(bad.status));
    const acc = await raw(alice, 'POST', '/api/v1/operations', { type: 'move', documentIds: [...batch, unknown], targetFolderId: archive.id });
    check('POST /operations -> 202 with id and status', acc.status === 202 && !!acc.json.id && acc.json.status === 'queued', String(acc.status));
    const done = await waitOperation(alice, acc.json.id);
    check('the move finishes partial: 3 done, 1 failed', done.status === 'partial' && done.counts.done === 3 && done.counts.failed === 1, JSON.stringify(done.counts));
    check('the unknown id failed with NOT_FOUND', done.items.find((i) => i.documentId === unknown)?.errorCode === 'NOT_FOUND');
    const moved = await Promise.all(batch.map((id) => api(alice, 'GET', `/api/v1/documents/${id}`)));
    check('the three documents are now in Archive 2026', moved.every((d) => d.folderId === archive.id));
    check('bob cannot read the operation (404)', (await raw(bob, 'GET', `/api/v1/operations/${acc.json.id}`)).status === 404);
    check('gina cannot read it either (404)', (await raw(gina, 'GET', `/api/v1/operations/${acc.json.id}`)).status === 404);
    const trash = await raw(alice, 'POST', '/api/v1/operations', { type: 'trash', documentIds: batch });
    const tdone = trash.status === 202 ? await waitOperation(alice, trash.json.id) : null;
    check('a bulk trash finishes done', tdone?.status === 'done' && tdone.counts.done === 3, tdone ? JSON.stringify(tdone.counts) : String(trash.status));
    cleanup.length = 0;
    cleanup.push(probeId);
  }

  console.log('\n7. cross-tenant');
  check('gina cannot list acme annotations (404)', (await raw(gina, 'GET', `/api/v1/documents/${inv.id}/annotations`)).status === 404);
  check('gina cannot annotate an acme document (404)', (await raw(gina, 'POST', `/api/v1/documents/${inv.id}/annotations`, { type: 'rectangle', geometry: geo(1) })).status === 404);
  check('gina cannot change an acme annotation (404)', (await raw(gina, 'PATCH', url(hl.json?.id ?? randomUUID()), { color: '#000000' }, { headers: { 'If-Match': 'W/"0"' } })).status === 404);
} catch (e) {
  check('probe aborted', false, e instanceof Error ? e.message : String(e));
} finally {
  // Throw-away documents go to the trash (best effort).
  try {
    const alice = await signIn('acme', 'alice');
    for (const id of cleanup) {
      const d = await raw(alice, 'GET', `/api/v1/documents/${id}`);
      if (d.status === 200 && d.json.status !== 'trashed') await raw(alice, 'DELETE', `/api/v1/documents/${id}`, undefined, { headers: { 'If-Match': d.headers.etag } });
    }
  } catch {
    /* best effort */
  }
}

console.log(failures ? `\n${failures} check(s) failed` : '\nPhase 6 probe: OK');
process.exit(failures ? 1 : 0);
