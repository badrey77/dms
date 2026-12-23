#!/usr/bin/env node
/**
 * `pnpm test:isolation` (T2.09): tenant isolation suite against the running demo stack (`pnpm demo:phase2`).
 *
 * Signs in acme's admin and globex's admin (gina), collects acme ids through the API, then runs every check
 * module of ./checks/index.mjs (CORE: every OpenAPI operation with acme ids, RLS coverage, tenant-prefixed object
 * keys and presigned URLs, tenantId on outbox events and jobs, per-tenant dedup). PIPE (and later streams) add
 * modules there. Exit code 1 when any check fails.
 *
 *   pnpm test:isolation               all checks
 *   pnpm test:isolation api-operations rls-coverage     only these modules
 *   pnpm test:isolation --verbose     print every passing check too
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, origin, raw, signIn } from '../demo/session.mjs';
import { CHECKS } from './checks/index.mjs';

const COMPOSE = ['compose', '-f', fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url))];
const verbose = process.argv.includes('--verbose');
const only = process.argv.slice(2).filter((a) => !a.startsWith('-'));

const results = [];
function check(name, ok, detail) {
  const status = ok === 'warn' ? 'WARN' : ok ? 'PASS' : 'FAIL';
  results.push({ name, status, detail });
  if (status !== 'PASS' || verbose) console.log(`${status}  ${name}${detail ? `  (${detail})` : ''}`);
}

/** Statements in one psql session in the postgres container as <user> (dev passwords = role names; postgres = superuser). */
function psql(user, ...statements) {
  const pw = user === 'postgres' ? 'postgres' : user;
  const out = execFileSync(
    'docker',
    [...COMPOSE, 'exec', '-T', 'postgres', 'psql', `postgresql://${user}:${pw}@localhost:5432/dms`, '-v', 'ON_ERROR_STOP=1', '-tAq', ...statements.flatMap((x) => ['-c', x])],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return out.trim().split(/\r?\n/).filter(Boolean);
}

async function collectIds(admin) {
  const ids = { tenantId: null, users: [], groups: [], roles: [], folders: [], documents: [] };
  const root = await api(admin, 'GET', '/api/v1/folders/root');
  ids.folders.push(root.id);
  const queue = [root.id];
  while (queue.length && ids.documents.length < 20) {
    const f = queue.shift();
    const page = await api(admin, 'GET', `/api/v1/folders/${f}/children?limit=200`);
    for (const i of page.items) {
      if (i.kind === 'folder') {
        ids.folders.push(i.id);
        queue.push(i.id);
      } else ids.documents.push(i.id);
    }
  }
  ids.users = (await api(admin, 'GET', '/api/v1/users?limit=100')).items.map((u) => u.id);
  ids.groups = (await api(admin, 'GET', '/api/v1/groups?limit=100')).items.map((g) => g.id);
  ids.roles = (await api(admin, 'GET', '/api/v1/roles')).items.map((r) => r.id);
  ids.aclId = (await api(admin, 'GET', `/api/v1/folders/${root.id}/acl`)).aclId;
  const jobs = await api(admin, 'GET', '/api/v1/ingest?limit=5');
  ids.ingestJobs = jobs.items.map((j) => j.id);
  ids.uploads = jobs.items.flatMap((j) => j.items.map((i) => i.uploadId));
  ids.rootName = root.name;
  // Phase 4: templates (and a field), tags, and a link of the first document when there is one.
  const templates = await api(admin, 'GET', '/api/v1/templates?status=all&limit=50');
  ids.templates = templates.items.map((t) => t.id);
  ids.fields = [];
  if (ids.templates.length) ids.fields = (await api(admin, 'GET', `/api/v1/templates/${ids.templates[0]}`)).fields.map((f) => f.id);
  ids.tags = (await api(admin, 'GET', '/api/v1/tags?limit=50')).items.map((t) => t.id);
  ids.links = [];
  for (const d of ids.documents) {
    const links = await api(admin, 'GET', `/api/v1/documents/${d}/links`);
    if (links.items.length) {
      ids.links = links.items.map((l) => l.id);
      ids.linkDocument = d;
      break;
    }
  }
  // Phase 5: the admin's saved searches (search leaks are checked in ./checks/search.mjs).
  ids.savedSearches = (await api(admin, 'GET', '/api/v1/saved-searches')).items.map((s) => s.id);
  // Phase 6: stamps, and the annotations of the first document (404 or empty when the admin cannot read it).
  ids.stamps = (await api(admin, 'GET', '/api/v1/stamps')).items.map((x) => x.id);
  ids.annotations = [];
  for (const d of ids.documents.slice(0, 5)) {
    const r = await raw(admin, 'GET', `/api/v1/documents/${d}/annotations`);
    if (r.status === 200 && r.json.items.length) {
      ids.annotations = r.json.items.map((a) => a.id);
      ids.annotationDocument = d;
      break;
    }
  }
  // Phase 9: review items (the admin role holds review.process); an empty queue falls back to a random id.
  const review = await raw(admin, 'GET', '/api/v1/review-items?status=all&limit=5');
  ids.reviewItems = review.status === 200 ? review.json.items.map((i) => i.id) : [];
  // Phase 12: workflow definitions, tasks (every task the admin can read) and the workflow runs of the first documents.
  const defs = await raw(admin, 'GET', '/api/v1/workflow-defs?versions=all&limit=20');
  ids.workflowDefs = defs.status === 200 ? defs.json.items.map((d) => d.id) : [];
  const tasks = await raw(admin, 'GET', '/api/v1/tasks?view=all&status=all&limit=20');
  ids.tasks = tasks.status === 200 ? tasks.json.items.map((t) => t.id) : [];
  ids.workflows = [];
  for (const d of ids.documents.slice(0, 20)) {
    const w = await raw(admin, 'GET', `/api/v1/documents/${d}/workflows`);
    if (w.status === 200) ids.workflows.push(...w.json.items.map((i) => i.id));
  }
  // Phase 14: acme's retention schedules and legal holds (the acme admin cannot list them: read as superuser).
  const tid = "(select id from tenant where slug = 'acme')";
  ids.retentionSchedules = psql('postgres', `select id from retention_schedule where tenant_id = ${tid} limit 5`);
  ids.legalHolds = psql('postgres', `select id from legal_hold where tenant_id = ${tid} limit 5`);
  ids.dispositions = psql('postgres', `select id from disposition_batch where tenant_id = ${tid} limit 5`);
  return ids;
}

try {
  const openapi = JSON.parse(readFileSync(fileURLToPath(new URL('../../packages/contracts/openapi.json', import.meta.url)), 'utf8'));
  console.log('Tenant isolation suite (T2.09)\n');
  const acmeAdmin = await signIn('acme', 'admin');
  let gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
  // Phase 14: the records routes check records.manage / records.legal_hold before any lookup, and the admin role holds
  // neither (separation of duties). gina gets globex's Records manager role so those calls reach the tenant-scoped
  // lookup and must 404, like every other route she holds the permission for. Idempotent; new session afterwards.
  // Phase 15: the disposition routes need records.manage / records.dispose_approve (same role) and the audit export audit.export (Auditor).
  for (const key of ['records-manager', 'auditor']) {
    const role = (await api(gina, 'GET', '/api/v1/roles')).items.find((r) => r.key === key);
    if (!role) continue;
    const have = ((await api(gina, 'GET', `/api/v1/users/${gina.me.user.id}`)).roles ?? []).map((r) => r.id);
    if (!have.includes(role.id)) {
      await api(gina, 'PUT', `/api/v1/users/${gina.me.user.id}/roles`, { roleIds: [...have, role.id] });
      gina = await signIn('globex', 'gina', 'demo', 'globex-sso');
    }
  }
  const acme = await collectIds(acmeAdmin);
  acme.tenantId = psql('dms_platform', "select id from tenant where slug = 'acme'")[0];
  const globexTenantId = psql('dms_platform', "select id from tenant where slug = 'globex'")[0];
  if (!acme.documents.length) throw new Error('acme has no documents: run pnpm demo:phase2 first');
  console.log(`acme: ${acme.folders.length} folders, ${acme.documents.length} documents, ${acme.users.length} users; tenant ${acme.tenantId}\n`);

  const ctx = {
    openapi,
    origin,
    api,
    raw,
    psql,
    check,
    acme: { session: acmeAdmin, ids: acme, tenantId: acme.tenantId },
    globex: { session: gina, tenantId: globexTenantId },
  };
  for (const mod of CHECKS) {
    if (only.length && !only.includes(mod.name)) continue;
    console.log(`== ${mod.name}`);
    const before = results.length;
    try {
      await mod.run(ctx);
    } catch (e) {
      check(`${mod.name}: module crashed`, false, e instanceof Error ? e.message : String(e));
    }
    const mine = results.slice(before);
    console.log(`   ${mine.filter((r) => r.status === 'PASS').length} passed, ${mine.filter((r) => r.status === 'WARN').length} warnings, ${mine.filter((r) => r.status === 'FAIL').length} failed`);
  }
} catch (e) {
  check('setup', false, e instanceof Error ? e.message : String(e));
}

const failed = results.filter((r) => r.status === 'FAIL').length;
const warned = results.filter((r) => r.status === 'WARN').length;
console.log(`\n${results.length - failed - warned} passed, ${warned} warnings, ${failed} failed`);
console.log(failed ? 'Tenant isolation: FAILED' : 'Tenant isolation: OK');
process.exit(failed ? 1 : 0);
