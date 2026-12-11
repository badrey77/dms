#!/usr/bin/env node
/**
 * `pnpm demo:phase1` (T1.90): reset the stack and seed tenants acme and globex with empty roots (the Phase 0
 * stack script, which also runs migrations), write the fixture files to tools/demo/fixtures/ (nothing is
 * uploaded) and print the Phase 1 checklist (docs/demo/phase-1.md).
 *
 *   pnpm demo:phase1               full reset
 *   pnpm demo:phase1 --no-reset    keep existing data
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { writeFixtures } from './fixtures/generate.mjs';
import { PRESET, api, signIn } from './session.mjs';

const PORT = process.env.DMS_EDGE_PORT ?? '8080';
const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);

const stack = spawnSync(process.execPath, [fileURLToPath(new URL('./phase0.mjs', import.meta.url)), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' },
});
if (stack.status !== 0) {
  console.error('\n\x1b[31mdemo:phase1 failed while bringing up the stack (see above).\x1b[0m');
  process.exit(stack.status ?? 1);
}

// Phase 2 roots are "everyone: Viewer, admin: Owner" (T2.01). The Phase 1 demo has alice create folders and
// upload at the root, and bob edit: the admin gives both Editor on the root (through the ACL API, audited).
step('Give alice and bob Editor on the acme root (admin, ACL API)');
try {
  const admin = await signIn('acme', 'admin');
  const alice = await signIn('acme', 'alice');
  const bob = await signIn('acme', 'bob');
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  const roles = await api(admin, 'GET', '/api/v1/roles');
  const adminRole = roles.items.find((r) => r.key === 'admin');
  const acl = await api(admin, 'GET', `/api/v1/folders/${root.id}/acl`);
  const keep = acl.entries
    .filter((e) => !(e.principal.type === 'user' && [alice.me.user.id, bob.me.user.id].includes(e.principal.id)))
    .map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights }));
  if (!keep.some((e) => e.principalType === 'role' && e.principalId === adminRole.id)) keep.push({ principalType: 'role', principalId: adminRole.id, rights: PRESET.owner });
  const etag = `W/"${acl.rowVersion}"`;
  await api(admin, 'PUT', `/api/v1/folders/${root.id}/acl`, {
    inherit: false,
    entries: [...keep, ...[alice, bob].map((u) => ({ principalType: 'user', principalId: u.me.user.id, rights: PRESET.editor }))],
  }, { headers: { 'If-Match': etag } });
  console.log('  root ACL: everyone Viewer, admin Owner, alice Editor, bob Editor');
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase1 failed while granting rights:\x1b[0m ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}

step('Write the demo fixtures (nothing is uploaded: the demo uploads them through the UI)');
writeFixtures({ eicar: true });
const eicarOk = existsSync(`${fixtures}eicar.pdf`);
console.log(`  ${fixtures}`);
console.log('  invoice-acme.pdf (3 pages), invoice-acme-v2.pdf, scan-receipt.png' + (eicarOk ? ', eicar.pdf' : ''));
if (!eicarOk) console.log('  \x1b[33meicar.pdf was removed by local antivirus software; skip optional step 10.\x1b[0m');

const u = (s) => `http://${s}.localhost:${PORT}`;
console.log(`
\x1b[1;32mPhase 1 stack is up.\x1b[0m  Tenants acme and globex have empty roots.

Demo checklist (docs/demo/phase-1.md). Fixtures: tools/demo/fixtures/
  1. ${u('acme')} -> log in as alice / demo
  2. Browse -> Acme Corp -> New folder "Finance", open it, New folder "Invoices 2026"
       -> tree + breadcrumbs update; URL /browse/<id>; reload keeps the view
  3. In "Invoices 2026": Upload invoice-acme.pdf + scan-receipt.png
       -> two rows "Processing", within ~10 s thumbnails and no badge
  4. Open invoice-acme.pdf -> "Page 1 of 3"; zoom, Next page, thumbnail rail
  5. Check out -> "Checked out by you". Private window: bob / demo, same document
       -> "Checked out by Alice Martin", edit actions disabled with that reason
  6. As alice: Check in... invoice-acme-v2.pdf, comment "corrected total"
       -> "Processing new version...", then v2 in the header, lock gone
  7. Versions tab -> v2 (yours, "corrected total") and v1; open v1 -> "Viewing v1, not current"
  8. Activity tab -> viewed v1, checked in v2, checked out, viewed, created (actor + time)
  9. F2 in the grid: rename to "ACME INV-4471" -> saved; a concurrent rename in bob's window
       -> "This item changed, reload?" (412, ETag)
 10. (Optional) Upload eicar.pdf -> "Failed: malware detected", no document appears

Users (password demo): acme: admin, alice, bob, ivan, maria, rita, audrey; globex (via Globex SSO): gina, gary
Automated check: pnpm demo:verify 1      Stop: pnpm demo:down`);
