#!/usr/bin/env node
/**
 * Prepares what `apps/web/e2e/demo/phase14.demo.ts` needs on a stack seeded with `pnpm demo:phase14` (run by the spec, re-runnable):
 *  - `rita` can read Finance (viewer entry, added once), so the folder tree and the legal hold scope picker reach Finance / Invoices 2026
 *    (the seed only gives her access to that folder);
 *  - a fresh, run-stamped invoice in Finance / Invoices 2026, Active (records are permanent: each run declares a new one).
 * Prints one JSON line: {"invoice": "<document name>", "id": "<document id>"}.
 */
import { PRESET, api, setAcl, signIn } from './session.mjs';
import { activeInvoice, financeFolder, recordsFolder } from './phase14.mjs';

const admin = await signIn('acme', 'admin');
const alice = await signIn('acme', 'alice');
const rita = await signIn('acme', 'rita');
const finance = await financeFolder(admin);
const acl = await api(admin, 'GET', `/api/v1/folders/${finance.id}/acl`);
const entries = acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
if (!entries.some((e) => e.principalType === 'user' && e.principalId === rita.me.user.id)) {
  entries.push({ principalType: 'user', principalId: rita.me.user.id, rights: PRESET.viewer });
  await setAcl(admin, 'folders', finance.id, entries);
}
const folder = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
const no = `INV-7${String(Date.now()).slice(-5)}`;
const id = await activeInvoice(admin, folder, no);
const doc = await api(admin, 'GET', `/api/v1/documents/${id}`);
console.log(JSON.stringify({ invoice: doc.name, id }));
