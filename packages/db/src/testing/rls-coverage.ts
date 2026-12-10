/**
 * RLS coverage check (D-33). Reads the catalog and reports every table in schema `public` outside
 * {@link PLATFORM_TABLES} that is missing:
 *   - a `tenant_id uuid NOT NULL` column
 *   - ENABLE + FORCE row level security
 *   - the `tenant_isolation` policy (USING and WITH CHECK on app_current_tenant())
 *   - a unique key on exactly (tenant_id, id); a partitioned table may append its partition key columns
 *   - composite foreign keys: every FK to another tenant-owned table must lead with tenant_id on both sides
 * It also checks that the tenant roles have no privileges on platform tables.
 */
import pg from 'pg';
import { PLATFORM_TABLES } from '../tables.js';

export interface RlsViolation {
  table: string;
  problem: string;
}

export async function checkRlsCoverage(connectionString: string, platformTables: readonly string[] = PLATFORM_TABLES): Promise<RlsViolation[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const out: RlsViolation[] = [];
    const { rows: tables } = await client.query<{ oid: number; name: string; rls: boolean; force: boolean; partitioned: boolean }>(`
      select c.oid::int as oid, c.relname as name, c.relrowsecurity as rls, c.relforcerowsecurity as force,
             c.relkind = 'p' as partitioned
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
       order by c.relname`);
    const platform = new Set(platformTables);

    for (const t of tables) {
      if (platform.has(t.name)) {
        for (const role of ['dms_api', 'dms_worker']) {
          const { rows } = await client.query<{ ok: boolean }>(
            `select has_table_privilege($1, $2::regclass, 'SELECT,INSERT,UPDATE,DELETE') as ok`,
            [role, `public.${t.name}`],
          );
          if (rows[0]?.ok) out.push({ table: t.name, problem: `platform table is accessible to ${role}` });
        }
        continue;
      }
      const v = (problem: string) => out.push({ table: t.name, problem });

      const { rows: cols } = await client.query<{ attnum: number; name: string; type: string; notnull: boolean }>(
        `select attnum, attname as name, format_type(atttypid, atttypmod) as type, attnotnull as notnull
           from pg_attribute where attrelid = $1 and attnum > 0 and not attisdropped`,
        [t.oid],
      );
      const tenantCol = cols.find((c) => c.name === 'tenant_id');
      const idCol = cols.find((c) => c.name === 'id');
      if (!tenantCol) v('missing tenant_id column');
      else if (tenantCol.type !== 'uuid' || !tenantCol.notnull) v('tenant_id must be uuid NOT NULL');
      if (!t.rls) v('row level security not enabled');
      if (!t.force) v('row level security not forced');

      const { rows: pols } = await client.query<{ qual: string | null; check: string | null; cmd: string; permissive: string }>(
        `select qual, with_check as check, cmd, permissive from pg_policies where schemaname = 'public' and tablename = $1 and policyname = 'tenant_isolation'`,
        [t.name],
      );
      const pol = pols[0];
      if (!pol) v('missing tenant_isolation policy');
      else {
        if (pol.cmd !== 'ALL') v('tenant_isolation must apply to ALL commands');
        if (!pol.qual?.includes('app_current_tenant()') || !pol.check?.includes('app_current_tenant()')) {
          v('tenant_isolation must filter USING and WITH CHECK on app_current_tenant()');
        }
      }
      const { rows: otherPols } = await client.query<{ n: number }>(
        `select count(*)::int as n from pg_policies where schemaname = 'public' and tablename = $1 and policyname <> 'tenant_isolation' and permissive = 'PERMISSIVE'`,
        [t.name],
      );
      if ((otherPols[0]?.n ?? 0) > 0) v('extra PERMISSIVE policies would widen tenant_isolation');

      if (tenantCol && idCol) {
        // A unique index on a partitioned table must include the partition key: accept (tenant_id, id, <part key>).
        const { rows: uniq } = await client.query<{ n: number }>(
          `select count(*)::int as n from pg_index i
             left join pg_partitioned_table pt on pt.partrelid = i.indrelid
            where i.indrelid = $1 and i.indisunique and i.indpred is null
              and (string_to_array(i.indkey::text, ' ')::int[] = array[$2::int, $3::int]
                   or ($4 and (string_to_array(i.indkey::text, ' ')::int[])[1:2] = array[$2::int, $3::int]
                       and (string_to_array(i.indkey::text, ' ')::int[])[3:] <@ string_to_array(pt.partattrs::text, ' ')::int[]))`,
          [t.oid, tenantCol.attnum, idCol.attnum, t.partitioned],
        );
        if (!uniq[0]?.n) v('missing unique (tenant_id, id)');
      } else if (!idCol) {
        v('missing id column (needed for unique (tenant_id, id))');
      }

      const { rows: fks } = await client.query<{ name: string; ref: string; conkey: number[]; confkey: number[]; reftenant: number | null }>(
        `select con.conname as name, rc.relname as ref, con.conkey::int[] as conkey, con.confkey::int[] as confkey,
                (select attnum::int from pg_attribute where attrelid = con.confrelid and attname = 'tenant_id') as reftenant
           from pg_constraint con join pg_class rc on rc.oid = con.confrelid
          where con.conrelid = $1 and con.contype = 'f'`,
        [t.oid],
      );
      for (const fk of fks) {
        if (platform.has(fk.ref)) continue; // e.g. tenant_id -> tenant(id)
        const leads = tenantCol && fk.conkey[0] === tenantCol.attnum && fk.reftenant !== null && fk.confkey[0] === fk.reftenant;
        if (!leads) v(`foreign key ${fk.name} -> ${fk.ref} is not composite on (tenant_id, …)`);
      }
    }
    return out;
  } finally {
    await client.end();
  }
}
