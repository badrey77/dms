#!/usr/bin/env node
/**
 * `pnpm demo:tamper-audit [<slug>]` (T2.07, DEV ONLY): simulates an attacker with database superuser rights who
 * edits one sealed audit row of the tenant (default acme) behind the application's back. The app roles cannot do
 * this (audit_event is insert-only and has an immutability trigger), so the script connects as the `postgres`
 * superuser of the local compose stack and disables triggers for its transaction. Afterwards `pnpm audit:verify`
 * reports the chain as BROKEN at that row.
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_ENV === 'production') {
  console.error('demo:tamper-audit is a development demo; refusing to run with NODE_ENV=production');
  process.exit(2);
}
const slug = process.argv[2] ?? 'acme';
if (!/^[a-z0-9-]+$/.test(slug)) {
  console.error(`bad tenant slug ${slug}`);
  process.exit(2);
}
const COMPOSE = ['compose', '-f', fileURLToPath(new URL('../../infra/docker-compose.yml', import.meta.url))];

const sql = `
begin;
set local session_replication_role = replica;
with target as (
  select s.seq, s.audit_id
    from audit_seal s join tenant t on t.id = s.tenant_id
   where t.slug = '${slug}'
   order by (select e.action = 'acl.changed' from audit_event e where e.id = s.audit_id) desc, s.seq desc
   limit 1)
update audit_event e
   set details = e.details || '{"tampered": true, "note": "edited behind the app"}'::jsonb
  from target
 where e.id = target.audit_id
returning target.seq, e.action, e.id;
commit;`;

const out = execFileSync(
  'docker',
  [...COMPOSE, 'exec', '-T', 'postgres', 'psql', 'postgresql://postgres:postgres@localhost:5432/dms', '-v', 'ON_ERROR_STOP=1', '-tAq', '-F', ' ', '-c', sql],
  { encoding: 'utf8' },
).trim();
const line = out.split(/\r?\n/).find((l) => /^\d+ /.test(l));
if (!line) {
  console.error(`no sealed audit row found for tenant ${slug}: is the worker running (it seals every few seconds)? Try pnpm audit:verify first.`);
  process.exit(1);
}
const [seq, action, id] = line.split(' ');
console.log(`Tampered with ${slug}'s sealed audit row seq ${seq} (${action}, ${id}): details now include "tampered": true.`);
console.log('Run pnpm audit:verify -> BROKEN at that seq (hash_mismatch).');
