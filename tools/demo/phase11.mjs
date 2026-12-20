#!/usr/bin/env node
/**
 * `pnpm demo:phase11` (T11.90): the Phase 10 stack and seed (`phase10.mjs` -> ... -> phase0), then the Phase 11 prerequisites
 * (docs/planning/phase11-interfaces.md):
 *
 *  - the folder "HR" at the root of acme, with its own ACL: admin and alice Owner (REDACT + VIEW_UNREDACTED), bob Reader
 *    (read, download: NO VIEW_UNREDACTED);
 *  - the document "HR letter" (tools/demo/fixtures/hr-letter.pdf, 2 pages) with a FAKE IBAN and the FAKE social security number
 *    123-45-6789 on page 1, ingested and indexed.
 *
 *   pnpm demo:phase11               full reset
 *   pnpm demo:phase11 --no-reset    keep existing data
 *   pnpm demo:phase11 --only        only the Phase 11 setup on an already seeded stack
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRESET, api, ingestFile, setAcl, signIn, waitForIngest } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));
export const SSN = '123-45-6789';
export const IBAN = 'FR7630006000011234567890189';
export const READER = ['readMeta', 'readContent', 'download'];

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

/** The HR folder (alice Owner, bob Reader) and the HR letter in it (shared with phase11-probe.mjs). Idempotent. */
export async function seedHrSetup(admin, alice, bob, { name = 'HR letter', fixture = './fixtures/hr-letter.pdf', bytes } = {}) {
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const kids = async (id) => (await api(admin, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;
  let hr = (await kids(root.id)).find((i) => i.kind === 'folder' && i.name === 'HR');
  if (!hr) hr = await api(admin, 'POST', '/api/v1/folders', { parentId: root.id, name: 'HR' });
  await setAcl(admin, 'folders', hr.id, [
    { principalType: 'user', principalId: admin.me.user.id, rights: PRESET.owner },
    { principalType: 'user', principalId: alice.me.user.id, rights: PRESET.owner },
    { principalType: 'user', principalId: bob.me.user.id, rights: READER },
  ]);
  let doc = (await kids(hr.id)).find((i) => i.kind === 'document' && i.name === name);
  if (!doc) {
    if (!bytes && !existsSync(here(fixture))) throw new Error(`fixture ${fixture} missing (node tools/demo/fixtures/make-phase11-fixtures.mjs)`);
    const job = await waitForIngest(alice, (await ingestFile(alice, hr.id, `${name}.pdf`, bytes ?? readFileSync(here(fixture)), 'application/pdf')).id, 180_000);
    doc = await api(alice, 'GET', `/api/v1/documents/${job.documentId}`);
  }
  return { hr, doc };
}

if (isMain) {
  const only = process.argv.includes('--only');
  const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase10.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
  if (seed.status !== 0) {
    console.error('\n\x1b[31mdemo:phase11 failed while seeding Phase 10 (see above).\x1b[0m');
    process.exit(seed.status ?? 1);
  }
  try {
    step('Phase 11 seed: HR folder, HR letter, alice (redact + view unredacted), bob (Reader)');
    const admin = await signIn('acme', 'admin');
    const alice = await signIn('acme', 'alice');
    const bob = await signIn('acme', 'bob');
    const { hr, doc } = await seedHrSetup(admin, alice, bob);
    console.log(`  folder HR: ${hr.id}`);
    console.log(`  document HR letter: ${doc.id} (fake SSN ${SSN}, fake IBAN ${IBAN})`);
    console.log(`  alice rights: ${(await api(alice, 'GET', `/api/v1/documents/${doc.id}`)).rights.join(', ')}`);
    console.log(`  bob rights:   ${(await api(bob, 'GET', `/api/v1/documents/${doc.id}`)).rights.join(', ')}`);
    console.log(`
\x1b[1mPhase 11 demo, facts for the steps (docs/demo/phase-11.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      alice / demo (redacts, sees originals), bob / demo (Reader, redacted copy only)
  Document            HR / HR letter   (page 1: the SSN and the IBAN)
  Find and redact     GET /api/v1/documents/{id}/versions/1/text/find?q=${SSN}   then draw/create the marks
  Apply               POST /api/v1/documents/{id}/versions/1/redactions/apply {"reason":"GDPR request"}   -> 202
  Then                pnpm demo:verify 11   (automated version: it uploads and redacts its own copies of the letter; the seeded HR letter stays unredacted)
`);
  } catch (e) {
    console.error(`\n\x1b[31mdemo:phase11 failed: ${e.message}\x1b[0m`);
    process.exit(1);
  }
}
