#!/usr/bin/env node
/**
 * Prepares what `apps/web/e2e/demo/phase14.demo.ts` needs on a stack seeded with `pnpm demo:phase14` (run by the spec, re-runnable):
 *  - `rita` can read Finance (the seed's viewer entry, re-applied if missing);
 *  - a fresh, run-stamped invoice in Finance / Invoices 2026, Active (records are permanent: each run declares a new one).
 * Prints one JSON line: {"invoice": "<document name>", "id": "<document id>"}.
 */
import { api, signIn } from './session.mjs';
import { activeInvoice, financeFolder, recordsFolder, ritaReadsFinance } from './phase14.mjs';

const admin = await signIn('acme', 'admin');
const alice = await signIn('acme', 'alice');
const rita = await signIn('acme', 'rita');
const finance = await financeFolder(admin);
await ritaReadsFinance(admin, finance, rita.me.user.id); // the seed grants it too; kept so the spec runs on an older seed
const folder = await recordsFolder(admin, finance, 'Invoices 2026', alice.me.user.id, rita.me.user.id);
const no = `INV-7${String(Date.now()).slice(-5)}`;
const id = await activeInvoice(admin, folder, no);
const doc = await api(admin, 'GET', `/api/v1/documents/${id}`);
console.log(JSON.stringify({ invoice: doc.name, id }));
