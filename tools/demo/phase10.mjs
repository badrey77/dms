#!/usr/bin/env node
/**
 * `pnpm demo:phase10` (T10.90): the Phase 9 stack and seed (`phase9.mjs` -> ... -> phase0), then the Phase 10 prerequisites
 * (docs/planning/phase10-interfaces.md):
 *
 *  - folders Finance / Bulk import (target of the bulk manifest) and Finance / Inbox (target of the capture sources);
 *  - capture sources of acme: "Scanner 1" (watched folder tools/demo/inbox/scanner1, mounted at /inbox/scanner1 in the worker,
 *    polled every 10 s) and "Demo mailbox" (IMAP greenmail:3143, user demo, secret demo), both into Finance / Inbox;
 *  - the committed fixtures exist (tools/demo/fixtures/bulk/{manifest.csv,bulk.zip}, fixtures/inbox/batch-with-separators.pdf).
 *
 *   pnpm demo:phase10              full reset
 *   pnpm demo:phase10 --no-reset   keep existing data
 *   pnpm demo:phase10 --only       only the Phase 10 setup on an already seeded stack
 *
 * The worker needs the inbox mount and GreenMail (infra/compose/app.yml, pipe.yml): `pnpm demo:phase10` brings them up with
 * the rest of the stack. Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, signIn } from './session.mjs';

const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

const only = process.argv.includes('--only');
const seed = only ? { status: 0 } : spawnSync(process.execPath, [here('./phase9.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' } });
if (seed.status !== 0) {
  console.error('\n\x1b[31mdemo:phase10 failed while seeding Phase 9 (see above).\x1b[0m');
  process.exit(seed.status ?? 1);
}

/** Folders and capture sources (shared with phase10-probe.mjs). Idempotent. */
export async function seedCaptureSetup(admin) {
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const kids = async (id) => (await api(admin, 'GET', `/api/v1/folders/${id}/children?limit=200`)).items;
  const finance = (await kids(root.id)).find((i) => i.kind === 'folder' && i.name === 'Finance');
  if (!finance) throw new Error('Finance folder missing (run pnpm demo:phase1 first)');
  const ensure = async (name) =>
    (await kids(finance.id)).find((i) => i.kind === 'folder' && i.name === name) ?? (await api(admin, 'POST', '/api/v1/folders', { parentId: finance.id, name }));
  const bulk = await ensure('Bulk import');
  const inbox = await ensure('Inbox');
  const existing = (await api(admin, 'GET', '/api/v1/capture-sources')).items;
  const scanner =
    existing.find((s) => s.name === 'Scanner 1') ??
    (await api(admin, 'POST', '/api/v1/capture-sources', { name: 'Scanner 1', config: { kind: 'directory', path: 'scanner1' }, targetFolderId: inbox.id, pollSeconds: 10 }));
  const mailbox =
    existing.find((s) => s.name === 'Demo mailbox') ??
    (await api(admin, 'POST', '/api/v1/capture-sources', {
      name: 'Demo mailbox',
      config: { kind: 'imap', host: 'greenmail', port: 3143, secure: false, username: 'demo', mailbox: 'INBOX' },
      secret: 'demo',
      targetFolderId: inbox.id,
      pollSeconds: 10,
    }));
  return { finance, bulk, inbox, scanner, mailbox };
}

try {
  mkdirSync(here('./inbox/scanner1'), { recursive: true });
  step('Phase 10 seed: folders and capture sources');
  const admin = await signIn('acme', 'admin');
  const { bulk, inbox, scanner, mailbox } = await seedCaptureSetup(admin);
  console.log(`  folder Finance / Bulk import: ${bulk.id}`);
  console.log(`  folder Finance / Inbox:       ${inbox.id}`);
  console.log(`  source Scanner 1 (directory scanner1): ${scanner.id}`);
  console.log(`  source Demo mailbox (IMAP greenmail:3143): ${mailbox.id}`);
  for (const f of ['bulk/manifest.csv', 'bulk/bulk.zip', 'inbox/batch-with-separators.pdf']) {
    console.log(`  fixture ${f}: ${existsSync(here(`./fixtures/${f}`)) ? 'ok' : 'MISSING (node tools/demo/fixtures/make-phase10-fixtures.mjs)'}`);
  }
  console.log(`
\x1b[1mPhase 10 demo, facts for the steps (docs/demo/phase-10.md)\x1b[0m
  Sign in             http://acme.localhost:${PORT}      alice / demo (bulk import), admin / demo (capture sources), operator / demo (platform.localhost)
  Bulk import         POST /api/v1/ingest/batches   manifest.csv + bulk.zip (dryRun first: row 57 has template 'Invoce')
  Watched folder      copy tools/demo/fixtures/inbox/batch-with-separators.pdf to tools/demo/inbox/scanner1/   (3 documents in Finance / Inbox)
  Mailbox             pnpm demo:send-mail   (1 e-mail + 2 attachments, linked attachment_of)
  Platform            GET /platform/v1/volumes/stats    GET /platform/v1/maintenance   (operator / demo)
  Then                pnpm demo:verify 10   (automated version)
`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase10 failed: ${e.message}\x1b[0m`);
  process.exit(1);
}
