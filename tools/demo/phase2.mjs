#!/usr/bin/env node
/**
 * `pnpm demo:phase2` (T2.90): reset the stack (Phase 0 script: migrations, tenants acme and globex), then seed the
 * Phase 2 data through the API, as the users themselves would (docs/planning/phase2-interfaces.md §8):
 *
 *  - acme: every demo user signs in once (JIT + group sync from the Keycloak `groups` claim: finance = alice,
 *    maria; hr = alice, bob); admin (bootstrap admin) makes audrey an auditor; ivan has no role.
 *  - Finance (group finance Owner, role admin Owner) / Invoices 2026 with invoice-acme.pdf, invoice-acme-v2.pdf;
 *    HR (group hr Owner, role admin Owner) / Contracts with scan-receipt.png. Documents go through the pipeline.
 *  - globex: gina (bootstrap admin, through Globex SSO) creates local groups finance and hr (gina in both), the
 *    same folders, ACLs and documents (invoice-acme.pdf is in both tenants: two blobs, per-tenant dedup).
 *
 *   pnpm demo:phase2               full reset
 *   pnpm demo:phase2 --no-reset    keep existing data (seeding is skipped when Finance already exists)
 *
 * Env: DMS_EDGE_PORT (default 8080).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { writeFixtures } from './fixtures/generate.mjs';
import { PRESET, api, ingestFile, origin, setAcl, signIn, waitForIngest } from './session.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
const step = (msg) => console.log(`\n\x1b[1m==> ${msg}\x1b[0m`);
const FILES = {
  'invoice-acme.pdf': 'application/pdf',
  'invoice-acme-v2.pdf': 'application/pdf',
  'scan-receipt.png': 'image/png',
};

const stack = spawnSync(process.execPath, [fileURLToPath(new URL('./phase0.mjs', import.meta.url)), ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: { ...process.env, DMS_DEMO_SKIP_CHECKLIST: '1' },
});
if (stack.status !== 0) {
  console.error('\n\x1b[31mdemo:phase2 failed while bringing up the stack (see above).\x1b[0m');
  process.exit(stack.status ?? 1);
}

async function child(session, parentId, name) {
  const page = await api(session, 'GET', `/api/v1/folders/${parentId}/children?limit=200`);
  const found = page.items.find((i) => i.kind === 'folder' && i.name === name);
  return found ?? api(session, 'POST', '/api/v1/folders', { parentId, name });
}

/** Folders, ACLs and documents of one tenant; `groups` = {finance, hr} group ids. */
async function seedTree(session, groups) {
  const root = await api(session, 'GET', '/api/v1/folders/root');
  const roles = await api(session, 'GET', '/api/v1/roles');
  const adminRole = roles.items.find((r) => r.key === 'admin').id;
  const tree = {};
  for (const [top, sub, group] of [
    ['Finance', 'Invoices 2026', groups.finance],
    ['HR', 'Contracts', groups.hr],
  ]) {
    const f = await child(session, root.id, top);
    await setAcl(session, 'folders', f.id, [
      { principalType: 'group', principalId: group, rights: PRESET.owner },
      { principalType: 'role', principalId: adminRole, rights: PRESET.owner },
    ]);
    tree[top] = f.id;
    tree[sub] = (await child(session, f.id, sub)).id;
  }
  const docs = {};
  for (const [folder, file] of [
    ['Invoices 2026', 'invoice-acme.pdf'],
    ['Invoices 2026', 'invoice-acme-v2.pdf'],
    ['Contracts', 'scan-receipt.png'],
  ]) {
    const existing = (await api(session, 'GET', `/api/v1/folders/${tree[folder]}/children?limit=200`)).items.find((i) => i.name === file);
    if (existing) {
      docs[file] = existing.id;
      continue;
    }
    const job = await ingestFile(session, tree[folder], file, readFileSync(`${fixtures}${file}`), FILES[file]);
    docs[file] = (await waitForIngest(session, job.id)).documentId;
    console.log(`  ${session.slug}: ${folder}/${file} -> ${docs[file]}`);
  }
  return { tree, docs };
}

try {
  step('Write the demo fixtures');
  writeFixtures();

  step('acme: every demo user signs in once (JIT account + groups from the Keycloak claim)');
  const acme = {};
  for (const u of ['admin', 'alice', 'bob', 'maria', 'ivan', 'rita', 'audrey']) {
    acme[u] = await signIn('acme', u);
    const groups = acme[u].me.groups.map((g) => g.name).join(', ') || '-';
    const roles = acme[u].me.roles.map((r) => r.key).join(', ') || '-';
    console.log(`  ${u.padEnd(7)} groups: ${groups.padEnd(14)} roles: ${roles}`);
  }
  if (!acme.admin.me.permissions.includes('admin.users')) throw new Error('admin@acme.test did not become the tenant admin');

  step('acme: admin makes audrey an auditor');
  const acmeRoles = await api(acme.admin, 'GET', '/api/v1/roles');
  const auditor = acmeRoles.items.find((r) => r.key === 'auditor');
  await api(acme.admin, 'PUT', `/api/v1/users/${acme.audrey.me.user.id}/roles`, { roleIds: [auditor.id] });

  step('acme: Finance and HR trees, their ACLs, and the documents (through the ingest pipeline)');
  const acmeGroups = await api(acme.admin, 'GET', '/api/v1/groups?limit=100');
  const gid = (items, name) => {
    const g = items.find((x) => x.name === name);
    if (!g) throw new Error(`group ${name} not found (did the groups claim arrive?)`);
    return g.id;
  };
  const acmeSeed = await seedTree(acme.admin, { finance: gid(acmeGroups.items, 'finance'), hr: gid(acmeGroups.items, 'hr') });

  step('globex: gina (Globex SSO) and gary sign in; gina creates local groups finance and hr');
  const gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  const gary = await signIn('globex', 'gary', 'demo', 'globex-sso');
  if (!gina.me.permissions.includes('admin.users')) throw new Error('gina@globex.example did not become the tenant admin');
  const globexGroups = {};
  for (const name of ['finance', 'hr']) {
    const list = await api(gina, 'GET', `/api/v1/groups?q=${name}`);
    const g = list.items.find((x) => x.name === name) ?? (await api(gina, 'POST', '/api/v1/groups', { name }));
    await api(gina, 'PUT', `/api/v1/groups/${g.id}/members`, { userIds: name === 'hr' ? [gina.me.user.id, gary.me.user.id] : [gina.me.user.id] });
    globexGroups[name] = g.id;
  }

  step('globex: the same tree, ACLs and documents');
  const globexSeed = await seedTree(gina, globexGroups);

  const docUrl = `${origin('acme')}/documents/${acmeSeed.docs['invoice-acme.pdf']}`;
  console.log(`
\x1b[1;32mPhase 2 stack is seeded.\x1b[0m

Finance document (acme): ${docUrl}
globex copy:             ${origin('globex')}/documents/${globexSeed.docs['invoice-acme.pdf']}

Demo checklist: docs/demo/phase-2.md
  - alice (finance, hr) opens the Finance document; bob (hr) gets "not found" for the same URL; ivan sees neither tree
  - admin: Users / Groups / Roles admin; Permissions dialog on Finance (break and restore inheritance)
  - admin deactivates bob -> bob's next click: "account disabled"; reactivate
  - move "Invoices 2026" under HR -> its ACL follows (alice keeps access through hr), move it back
  - delete a document -> Trash (Documents?trashedBy=me) -> restore
  - audrey (auditor): Audit log; pnpm audit:verify -> OK; pnpm demo:tamper-audit; pnpm audit:verify -> BROKEN at the row
  - pnpm test:isolation -> every acme id answers 404/401 on globex

Users (password demo): acme: admin, alice, bob, ivan, maria, rita, audrey; globex (via Globex SSO): gina, gary
Automated check: pnpm demo:verify 2      Stop: pnpm demo:down`);
} catch (e) {
  console.error(`\n\x1b[31mdemo:phase2 failed:\x1b[0m ${e instanceof Error ? e.message : e}`);
  console.error('Logs: docker compose -f infra/docker-compose.yml --profile app logs --tail 100 api worker');
  process.exit(1);
}
