#!/usr/bin/env node
/**
 * Phase 4 API probes (run by `pnpm demo:verify 4` after `pnpm demo:phase4`), against the running compose stack.
 * The seeded documents are only read (one link to ACME INV-4471 is added and removed again); everything else uses a
 * throw-away template `_probe-…` (admin) and document `_probe-….pdf` (maria, Finance), both removed at the end, so the
 * browser demo starts from the seeded state (no Invoice template).
 *
 *  1. Seed: ACME INV-4471 and scan-receipt.png readable by alice; tags q3, paid, vendor-acme; autocomplete "pa".
 *  2. Templates (T4.01): maria gets 403; admin creates the template, 428 / 200 on reorder.
 *  3. Metadata (T4.02): 428 without If-Match, 422 per field ("4471" fails INV-\d+), 200, 412 on a stale ETag.
 *  4. Tags (T4.03): PUT q4 + paid.
 *  5. Links (T4.04): a hidden target (HR, maria is finance only) is 404; a link to INV-4471 is seen from both ends by
 *     alice; bob (hr) cannot see either document.
 *  6. History (T4.05): before / after and who, newest first.
 *
 * Exits non-zero when any check fails.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, ingestFile, raw, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}
const child = async (s, folderId, name, kind) =>
  (await api(s, 'GET', `/api/v1/folders/${folderId}/children?limit=200`)).items.find((i) => i.kind === kind && i.name === name) ?? null;

const stamp = Date.now();
let cleanup = async () => {};

try {
  const alice = await signIn('acme', 'alice');
  const maria = await signIn('acme', 'maria');
  const bob = await signIn('acme', 'bob');
  const admin = await signIn('acme', 'admin');
  const root = await api(alice, 'GET', '/api/v1/folders/root');
  const finance = await child(alice, root.id, 'Finance', 'folder');
  const invoices = finance && (await child(alice, finance.id, 'Invoices 2026', 'folder'));
  const hr = await child(alice, root.id, 'HR', 'folder');
  const contracts = hr && (await child(alice, hr.id, 'Contracts', 'folder'));

  // 1. Seed
  const inv = invoices && (await child(alice, invoices.id, 'ACME INV-4471', 'document'));
  const receipt = contracts && (await child(alice, contracts.id, 'scan-receipt.png', 'document'));
  check('ACME INV-4471 and scan-receipt.png are readable by alice', !!inv && !!receipt);
  const tags = await api(alice, 'GET', '/api/v1/tags?limit=50');
  const tagNames = tags.items.map((t) => t.name);
  check('seeded tags q3, paid, vendor-acme exist', ['q3', 'paid', 'vendor-acme'].every((t) => tagNames.includes(t)), tagNames.join(', '));
  const pa = await api(alice, 'GET', '/api/v1/tags?q=pa');
  check('autocomplete "pa" suggests "paid" first', pa.items[0]?.name === 'paid', pa.items.map((t) => t.name).join(', '));

  // 2. Templates
  const denied = await raw(maria, 'POST', '/api/v1/templates', { name: `_probe-${stamp}-x` });
  check('maria (no admin.templates) cannot create a template -> 403', denied.status === 403 && denied.json?.code === 'PERMISSION_REQUIRED', `status = ${denied.status}`);
  const created = await raw(admin, 'POST', '/api/v1/templates', {
    name: `_probe-${stamp}`,
    fields: [
      { label: 'Invoice no', type: 'text', required: true, validation: { regex: 'INV-\\d+' } },
      { label: 'Vendor', type: 'text' },
      { label: 'Date', type: 'date', required: true },
      { label: 'Amount', type: 'money', validation: { currency: 'EUR' } },
    ],
  });
  const tpl = created.json;
  check('admin creates a template with 4 fields -> 201', created.status === 201 && tpl?.fields?.length === 4, `status = ${created.status}`);
  const keys = (t) => t.fields.map((f) => f.key).join(',');
  const order = ['invoice_no', 'vendor', 'amount', 'date'].map((k) => tpl.fields.find((f) => f.key === k).id);
  const noMatch = await raw(admin, 'PATCH', `/api/v1/templates/${tpl.id}`, { fieldOrder: order });
  check('reorder without If-Match -> 428', noMatch.status === 428, `status = ${noMatch.status}`);
  const moved = await api(admin, 'PATCH', `/api/v1/templates/${tpl.id}`, { fieldOrder: order }, { headers: { 'If-Match': created.headers.etag } });
  check('Amount moved above Date', keys(moved) === 'invoice_no,vendor,amount,date', keys(moved));

  // 3. Metadata on a throw-away document.
  const job = await ingestFile(maria, finance.id, `_probe-${stamp}.pdf`, readFileSync(`${fixtures}invoice-acme.pdf`), 'application/pdf');
  const probeId = (await waitForIngest(maria, job.id)).documentId;
  cleanup = async () => {
    const m = await raw(maria, 'GET', `/api/v1/documents/${probeId}/metadata`);
    if (m.json?.template) await raw(maria, 'PUT', `/api/v1/documents/${probeId}/template`, { templateId: null }, { headers: { 'If-Match': m.headers.etag } });
    const t = await raw(admin, 'GET', `/api/v1/templates/${tpl.id}`);
    if (t.status === 200) await raw(admin, 'DELETE', `/api/v1/templates/${tpl.id}`, undefined, { headers: { 'If-Match': t.headers.etag } });
    const d = await raw(maria, 'GET', `/api/v1/documents/${probeId}`);
    if (d.status === 200 && d.json.status !== 'trashed') await raw(maria, 'DELETE', `/api/v1/documents/${probeId}`, undefined, { headers: { 'If-Match': d.headers.etag } });
  };
  const noIf = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/template`, { templateId: tpl.id });
  check('PUT template without If-Match -> 428', noIf.status === 428, `status = ${noIf.status}`);
  const setT = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/template`, { templateId: tpl.id }, { headers: { 'If-Match': 'W/"0"' } });
  check('choose the template -> 200, fields empty', setT.status === 200 && setT.json?.values?.invoice_no === null, `status = ${setT.status}`);
  const bad = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/metadata`, { values: { invoice_no: '4471', date: '2026-10-01' } }, { headers: { 'If-Match': setT.headers.etag } });
  check('"4471" -> 422 METADATA_INVALID on invoice_no (pattern)', bad.status === 422 && bad.json?.errors?.[0]?.field === 'invoice_no' && bad.json.errors[0].code === 'pattern', `${bad.status} ${JSON.stringify(bad.json?.errors)}`);
  const values = { invoice_no: 'INV-4471', date: '2026-10-01', amount: 1250 };
  const ok = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/metadata`, { values }, { headers: { 'If-Match': setT.headers.etag } });
  check('valid values -> 200 with money normalized', ok.status === 200 && ok.json?.values?.amount?.currency === 'EUR', `status = ${ok.status}`);
  const again = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/metadata`, { values: { ...values, amount: 1300 } }, { headers: { 'If-Match': ok.headers.etag } });
  const stale = await raw(maria, 'PUT', `/api/v1/documents/${probeId}/metadata`, { values: { ...values, amount: 1400 } }, { headers: { 'If-Match': ok.headers.etag } });
  check('second save with the old ETag -> 412 VERSION_CONFLICT (conflict dialog)', again.status === 200 && stale.status === 412 && stale.json?.code === 'VERSION_CONFLICT', `${again.status} then ${stale.status}`);

  // 4. Tags
  const t = await api(maria, 'PUT', `/api/v1/documents/${probeId}/tags`, { tags: ['q4', 'paid'] });
  check('PUT tags q4, paid -> both on the document', t.tags.map((x) => x.name).join(',') === 'paid,q4', t.tags.map((x) => x.name).join(','));

  // 5. Links
  const hidden = await raw(maria, 'POST', `/api/v1/documents/${probeId}/links`, { targetId: receipt.id, type: 'related' });
  check('link to a document maria cannot read (HR) -> 404', hidden.status === 404, `status = ${hidden.status}`);
  const link = await raw(maria, 'POST', `/api/v1/documents/${probeId}/links`, { targetId: inv.id, type: 'related' });
  check('link to ACME INV-4471 as related -> 201', link.status === 201 && link.json?.direction === 'outgoing', `status = ${link.status}`);
  const fromInv = await api(alice, 'GET', `/api/v1/documents/${inv.id}/links`);
  check('alice sees the link from ACME INV-4471 (incoming)', fromInv.items.some((l) => l.id === link.json?.id && l.direction === 'incoming'));
  const bobSees = await raw(bob, 'GET', `/api/v1/documents/${probeId}/links`);
  check('bob (hr) cannot read the probe document -> 404', bobSees.status === 404, `status = ${bobSees.status}`);
  const del = await raw(maria, 'DELETE', `/api/v1/documents/${probeId}/links/${link.json?.id}`);
  check('remove the link -> 204', del.status === 204, `status = ${del.status}`);

  // 6. History
  const h = await api(alice, 'GET', `/api/v1/documents/${probeId}/metadata/history`);
  const actions = h.items.map((e) => e.action);
  const amount = h.items.find((e) => e.changes.some((c) => c.field === 'amount' && c.after?.amount === 1300));
  check(
    'history: link removed / added, tags, metadata and template changes, newest first',
    actions.slice(0, 3).join(',') === 'document.link_removed,document.link_added,document.tags_changed' && actions.at(-1) === 'document.template_changed',
    actions.join(', '),
  );
  const linkEntry = h.items.find((e) => e.action === 'document.link_added');
  check('history: the link entry names the other document ("related: ACME INV-4471")', linkEntry?.changes?.[0]?.after === `related: ${inv.name}`, JSON.stringify(linkEntry?.changes));
  check('history: amount 1250 -> 1300 by maria', !!amount && amount.changes.find((c) => c.field === 'amount').before?.amount === 1250 && amount.actor?.id === maria.me.user.id);
} catch (e) {
  check('probe ran', false, e instanceof Error ? e.message : String(e));
} finally {
  try {
    await cleanup();
  } catch (e) {
    console.log(`(cleanup failed: ${e instanceof Error ? e.message : e})`);
  }
}

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${failed ? `${failed} Phase 4 check(s) FAILED` : 'All Phase 4 API checks passed.'}`);
process.exit(failed ? 1 : 0);
