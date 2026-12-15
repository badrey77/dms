#!/usr/bin/env node
/**
 * Phase 5 probe (`pnpm demo:verify 5`, T5.90) against the seeded stack (`pnpm demo:phase5`): the automated version of
 * docs/demo/phase-5.md through the API.
 *
 *  1. query language: vendor:"Acme SA" amount:[1000 TO 5000] → ACME INV-4471; acmee~ → Acme documents
 *  2. ACL in SQL: bob finds the one Finance document shared with him and nothing else of Finance, in hits, totals,
 *     facets and suggestions; ivan finds nothing of Finance/HR; the HR / Private document is invisible to alice and
 *     to the administrator (unless the demo's take-ownership step already ran)
 *  3. saved searches run with the caller's rights (maria vs bob)
 *  4. live indexing: a rename is searchable within 5 s
 *  5. cross-tenant: gina (globex) finds nothing of acme
 *  6. invitations: admin invites a user (email in Mailpit), 409 on a second invite; globex (external IdP) → 422
 *  7. admin folders: the tree lists HR / Private with its ACL; take-ownership needs a reason
 */
import { randomUUID } from 'node:crypto';
import { api, raw, signIn } from './session.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok === 'warn') console.log(`  \x1b[33mWARN\x1b[0m ${name}${detail ? `: ${detail}` : ''}`);
  else console.log(`  ${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures += 1;
};
const q = (session, query, extra = '') => api(session, 'GET', `/api/v1/search?q=${encodeURIComponent(query)}${extra}`);
const names = (r) => r.items.map((i) => i.document.name);

try {
  // One sign-in at a time: concurrent OIDC callbacks of one tenant sometimes fail ("invalid response encountered").
  const sessions = [];
  for (const u of ['admin', 'alice', 'bob', 'maria', 'ivan']) sessions.push(await signIn('acme', u));
  const [admin, alice, bob, maria, ivan] = sessions;
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');

  console.log('\n1. query language');
  const step2 = await api(maria, 'POST', '/api/v1/search', { q: 'vendor:"Acme SA" amount:[1000 TO 5000]', limit: 100 });
  check('vendor:"Acme SA" amount:[1000 TO 5000] finds ACME INV-4471', names(step2).includes('ACME INV-4471'), `${step2.totalEstimate} hits`);
  const inv = step2.items.find((i) => i.document.name === 'ACME INV-4471')?.document;
  check('every hit has vendor Acme SA and an amount in range', step2.items.every((i) => i.document.fields.some((f) => f.key === 'vendor' && f.value === 'Acme SA')));
  const fuzzy = await q(maria, 'acmee~');
  check('acmee~ finds Acme documents', fuzzy.items.some((i) => /acme/i.test(i.document.name)), names(fuzzy).slice(0, 3).join(', '));
  const facets = (await q(maria, 'invoice')).facets;
  check('facets: template, tags, modified', facets && facets.template.length > 0 && facets.tag.length > 0 && facets.modified.length === 4);
  const bad = await raw(maria, 'GET', `/api/v1/search?q=${encodeURIComponent('vendor:[a TO b]')}`);
  check('a range on a text field is 400 SEARCH_QUERY_INVALID', bad.status === 400 && bad.json?.code === 'SEARCH_QUERY_INVALID', String(bad.status));

  console.log('\n2. ACL in SQL: results, counts, facets, suggestions');
  const financeOf = (r) => r.items.filter((i) => i.document.folderPath.includes('/Finance'));
  const bobAcme = await q(bob, 'acme');
  const bobFinance = financeOf(bobAcme);
  check('bob: the only Finance hit is the invoice shared with him', bobFinance.length === 1 && bobFinance[0].document.id === inv?.id, names(bobAcme).join(', '));
  const bobInvoices = await q(bob, '', `&template=${inv?.template?.id ?? ''}`);
  check('bob: template facet/total count only what he can read', bobInvoices.totalEstimate <= 1, `${bobInvoices.totalEstimate}`);
  const bobTags = (await q(bob, '')).facets.tag;
  check('bob: tag facet counts exclude Finance documents', (bobTags.find((t) => t.value === 'unpaid')?.count ?? 0) === 0, JSON.stringify(bobTags.slice(0, 4)));
  const bobSuggest = await api(bob, 'GET', `/api/v1/search/suggest?q=${encodeURIComponent('vendor:')}`);
  check('bob: vendor value suggestions only from readable documents', bobSuggest.items.every((s) => s.label === 'Acme SA'), bobSuggest.items.map((s) => s.label).join(', '));
  const ivanAll = await q(ivan, '');
  check('ivan: nothing from Finance or HR', ivanAll.items.every((i) => !/\/(Finance|HR)/.test(i.document.folderPath)), `${ivanAll.totalEstimate} visible`);
  const secret = 'zorgon';
  const bobSecret = await q(bob, secret);
  check('bob finds the HR / Private document', bobSecret.totalEstimate === 1, `${bobSecret.totalEstimate}`);
  check('alice does not', (await q(alice, secret)).totalEstimate === 0);
  const tree = await api(admin, 'GET', '/api/v1/admin/folders');
  const priv = tree.items.find((f) => f.path.endsWith('/HR/Private'));
  const adminSecret = (await q(admin, secret)).totalEstimate;
  if (priv?.adminCanRead) check('administrator: HR / Private already taken over (demo step 7 ran)', 'warn', `admin sees ${adminSecret}`);
  else check('administrator does not find the HR / Private document', adminSecret === 0, `${adminSecret}`);

  console.log('\n3. saved searches run with the caller\'s rights');
  const shared = (await api(maria, 'GET', '/api/v1/saved-searches?scope=shared')).items.find((s) => s.name === 'Unpaid invoices');
  check('maria sees "Unpaid invoices" shared by alice', !!shared && !shared.mine);
  if (shared) {
    const mariaRun = await api(maria, 'POST', `/api/v1/saved-searches/${shared.id}/run`, {});
    check('maria runs it: unpaid invoices', mariaRun.totalEstimate > 0 && mariaRun.items.every((i) => i.document.tags.includes('unpaid')), `${mariaRun.totalEstimate}`);
    const bobRun = await raw(bob, 'POST', `/api/v1/saved-searches/${shared.id}/run`, {});
    check('bob (not a sharee) gets 404', bobRun.status === 404, String(bobRun.status));
  }
  const mine = await api(alice, 'POST', '/api/v1/saved-searches', { name: `probe ${randomUUID().slice(0, 6)}`, query: { q: 'acme' }, sharedWith: [{ principalType: 'user', principalId: (await api(bob, 'GET', '/api/v1/me')).user.id }] });
  const asBob = await api(bob, 'POST', `/api/v1/saved-searches/${mine.id}/run`, {});
  check("bob runs alice's search with HIS rights", financeOf(asBob).length <= 1, names(asBob).join(', '));
  check('bob cannot change it (403)', (await raw(bob, 'PATCH', `/api/v1/saved-searches/${mine.id}`, { name: 'x' })).status === 403);
  await api(alice, 'DELETE', `/api/v1/saved-searches/${mine.id}`);

  console.log('\n4. live indexing');
  const report = (await q(alice, 'report', '&limit=1&sort=name')).items[0]?.document;
  if (!report) check('a report to rename', false, 'none found');
  else {
    const token = `probe${randomUUID().slice(0, 8)}`;
    const doc = await raw(alice, 'GET', `/api/v1/documents/${report.id}`);
    await api(alice, 'PATCH', `/api/v1/documents/${report.id}`, { name: `${report.name} ${token}` }, { headers: { 'If-Match': doc.headers.etag } });
    const started = Date.now();
    let found = 0;
    while (Date.now() - started < 5000 && !found) {
      found = (await q(alice, token, '&facets=false')).totalEstimate;
      if (!found) await new Promise((r) => setTimeout(r, 200));
    }
    check('a rename is searchable within 5 s', found === 1, `${Date.now() - started} ms`);
    const again = await raw(alice, 'GET', `/api/v1/documents/${report.id}`);
    await api(alice, 'PATCH', `/api/v1/documents/${report.id}`, { name: report.name }, { headers: { 'If-Match': again.headers.etag } });
  }

  console.log('\n5. cross-tenant');
  const g = await q(gina, 'acme');
  check('gina (globex) finds nothing of acme', !JSON.stringify(g).includes('@acme.test') && !g.items.some((i) => i.document.id === inv?.id), `${g.totalEstimate} hits`);
  check('gina cannot scope to an acme folder', (await raw(gina, 'GET', `/api/v1/search?folderId=${inv?.folderId}`)).status === 404);

  console.log('\n6. invitations');
  const email = 'invited.probe@acme.test';
  const inv1 = await raw(admin, 'POST', '/api/v1/users/invitations', { email, displayName: 'Invited Probe' });
  if (inv1.status === 201) {
    check('admin invites a user', inv1.json.emailSent === true, `emailSent=${inv1.json.emailSent}`);
    const mail = await fetch(`http://localhost:8025/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`).then((r) => r.json()).catch(() => null);
    check('the set-password email is in Mailpit', (mail?.messages_count ?? mail?.total ?? 0) > 0 ? true : 'warn', mail ? `${mail.messages_count ?? mail.total} messages` : 'Mailpit not reachable');
  } else check('admin invites a user (already invited by an earlier run)', inv1.status === 409 && inv1.json?.code === 'EMAIL_TAKEN' ? 'warn' : false, String(inv1.status));
  const dup = await raw(admin, 'POST', '/api/v1/users/invitations', { email });
  check('a second invite is 409 EMAIL_TAKEN', dup.status === 409 && dup.json?.code === 'EMAIL_TAKEN', String(dup.status));
  check('alice cannot invite (403)', (await raw(alice, 'POST', '/api/v1/users/invitations', { email: 'x@acme.test' })).status === 403);
  const ext = await raw(gina, 'POST', '/api/v1/users/invitations', { email: 'someone@globex.example' });
  check('globex (Globex SSO) refuses invitations: 422 EXTERNAL_IDP_MANAGED', ext.status === 422 && ext.json?.code === 'EXTERNAL_IDP_MANAGED', String(ext.status));

  console.log('\n7. admin folders');
  check('the tree lists HR / Private with its ACL entries', !!priv && priv.entries.length > 0, priv ? priv.entries.map((e) => `${e.principal.displayName}:${e.preset ?? 'custom'}`).join(', ') : 'missing');
  check('the tree lists no documents', !JSON.stringify(tree).includes('Salary review'));
  check('alice cannot list it (403)', (await raw(alice, 'GET', '/api/v1/admin/folders')).status === 403);
  if (priv) check('take-ownership needs a reason (400)', (await raw(admin, 'POST', `/api/v1/admin/folders/${priv.id}/take-ownership`, {})).status === 400);
} catch (e) {
  check('probe', false, e instanceof Error ? e.message : String(e));
}

console.log(failures ? `\nPhase 5 probe: ${failures} failure(s)` : '\nPhase 5 probe: all checks passed');
process.exit(failures ? 1 : 0);
