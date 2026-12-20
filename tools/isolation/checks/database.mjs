/**
 * Database-level isolation: RLS coverage of every tenant table (the same check as the integration tests), no rows
 * visible without a tenant, tenantId on every outbox event and tenant job, tenant-prefixed object keys and
 * per-tenant content dedup.
 */
import { fileURLToPath } from 'node:url';

const TENANT_TABLES_WITHOUT_TENANT = ['folder', 'document', 'document_version', 'acl', 'acl_entry', 'group', 'group_member', 'role', 'user_role', 'audit_event', 'audit_seal', 'file_blob', 'outbox_event', 'template', 'template_field', 'field_value', 'tag', 'document_tag', 'document_link'];

export default {
  name: 'database',
  async run(ctx) {
    // RLS coverage (D-33), as dms_owner on the published port.
    const mod = await import(new URL('../../../packages/db/dist/testing/index.js', import.meta.url).href).catch(() => null);
    if (!mod) ctx.check('RLS coverage', 'warn', `build @dms/db first (${fileURLToPath(new URL('../../../packages/db/dist/testing/', import.meta.url))} missing)`);
    else {
      const violations = await mod.checkRlsCoverage(`postgres://dms_owner:dms_owner@localhost:${process.env.DMS_PG_PORT ?? '5432'}/dms`);
      ctx.check('RLS coverage: every tenant table has tenant_id, forced RLS, tenant_isolation, composite keys', violations.length === 0, violations.slice(0, 5).map((v) => `${v.table}: ${v.problem}`).join('; '));
    }

    // Without app.tenant_id, the app role sees nothing.
    for (const t of TENANT_TABLES_WITHOUT_TENANT) {
      const n = ctx.psql('dms_api', `select count(*) from "${t}"`).pop();
      ctx.check(`dms_api without tenant: ${t} has 0 visible rows`, n === '0', `count = ${n}`);
    }
    // With acme's tenant, nothing of globex.
    const cross = ctx.psql('dms_api', `select set_config('app.tenant_id', '${ctx.acme.tenantId}', false)`, `select count(*) from folder where tenant_id <> '${ctx.acme.tenantId}'`).pop();
    ctx.check('dms_api as acme: 0 folders of another tenant', cross === '0', `count = ${cross}`);

    // Outbox events carry their tenant (read as the relay role, which reads across tenants).
    const outbox = ctx.psql('postgres', `select count(*) || ' ' || count(*) filter (where envelope->>'tenantId' is distinct from tenant_id::text) from outbox_event`).pop();
    const [total, bad] = outbox.split(' ');
    ctx.check('outbox: every event envelope has tenantId = its row tenant', bad === '0', `${bad} of ${total} wrong`);

    // pg-boss jobs: tenant queues always carry a tenantId of an existing tenant; platform queues (cron.*, platform.*: heartbeat, provision) and
    // pg-boss's own scheduler jobs (__pgboss__send-it, which enqueue cron.* and heartbeat) none.
    const jobs = ctx
      .psql(
        'postgres',
        `select count(*) || ' ' ||
                count(*) filter (where name not like 'cron.%' and name not like 'platform.%' and name not like '%heartbeat%' and name not like '\_\_pgboss\_\_%' and (data->>'tenantId') is null) || ' ' ||
                count(*) filter (where (data->>'tenantId') is not null and not exists (select 1 from tenant t where t.id::text = data->>'tenantId'))
           from pgboss.job`,
      )
      .pop();
    const [jt, jmissing, junknown] = jobs.split(' ');
    ctx.check('jobs: every tenant job has a tenantId (of an existing tenant)', jmissing === '0' && junknown === '0', `${jt} jobs, ${jmissing} without tenant, ${junknown} unknown tenant`);

    // Object keys are prefixed with the owning tenant (D-36): every *_key column of a tenant table. Not object keys: a template's key
    // (ingest_batch_row.template_key, workflow_def.trigger_template_key, the workflow def_key / step_key / task_key) and a capture source's dedup key (capture_seen.item_key: `msg:<Message-ID>` or a file name).
    const cols = ctx.psql(
      'postgres',
      `select c.table_name || '.' || c.column_name from information_schema.columns c
         join information_schema.columns t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.column_name = 'tenant_id'
        where c.table_schema = 'public' and c.column_name like '%key' and c.column_name not in ('idempotency_key', 'singleton_key', 'key', 'template_key', 'trigger_template_key', 'def_key', 'step_key', 'task_key', 'item_key')
          and c.data_type in ('text', 'character varying')`,
    );
    for (const col of cols) {
      const [table, column] = col.split('.');
      const r = ctx
        .psql('postgres', `select count(*) || ' ' || count(*) filter (where "${column}" is not null and "${column}" not like '%tenants/' || tenant_id::text || '/%') from "${table}"`)
        .pop();
      const [n, bad] = r.split(' ');
      ctx.check(`object keys: ${table}.${column} under tenants/<tenant_id>/`, bad === '0', `${bad} of ${n} outside the tenant prefix`);
    }

    // Per-tenant dedup (D-36): the same original ingested in both tenants is stored twice, once per tenant.
    const dedup = ctx
      .psql(
        'postgres',
        `select count(*) from (select sha256 from file_blob group by sha256 having count(distinct tenant_id) > 1) x`,
      )
      .pop();
    const shared = ctx.psql('postgres', `select count(*) from file_blob a join file_blob b on a.storage_key = b.storage_key and a.tenant_id <> b.tenant_id`).pop();
    ctx.check('dedup is per tenant: identical content has one blob per tenant, never a shared object', shared === '0' && Number(dedup) >= 1, `${dedup} hashes in several tenants, ${shared} shared keys`);
  },
};
