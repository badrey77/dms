/**
 * Binds PIPE's check module (./pipe.mjs, `run(ctx)` → `{name, ok, details}[]`, contract in
 * docs/planning/phase2-interfaces.md §11.5) to this harness: builds PIPE's `ctx` from the harness `ctx` and reports
 * each result through `ctx.check`.
 *
 * The PIPE probe ingests one fresh PDF per tenant. It does so in a throw-away folder `_isolation-<run>` under each
 * root, trashed afterwards (document then folder), so the demo tree stays as seeded.
 */
import { randomUUID } from 'node:crypto';
import { run as runPipe } from './pipe.mjs';

/** SQL literal for psql (no bind parameters through `docker exec psql -c`). */
function literal(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `array[${v.map(literal).join(',')}]::text[]`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return `'${String(v).replaceAll("'", "''")}'`;
}
const bind = (text, params = []) => text.replace(/\$(\d+)/g, (_, i) => literal(params[Number(i) - 1]));

const headersOf = (session) => ({ Cookie: session.cookie, 'X-CSRF-Token': session.csrf });

async function probeFolder(ctx, session, run) {
  const root = await ctx.api(session, 'GET', '/api/v1/folders/root');
  const f = await ctx.api(session, 'POST', '/api/v1/folders', { parentId: root.id, name: `_isolation-${run}` });
  return f.id;
}

/** Trash every document of the probe folder, then the folder (If-Match from each resource's ETag). */
async function trashProbeFolder(ctx, session, folderId) {
  const page = await ctx.api(session, 'GET', `/api/v1/folders/${folderId}/children?limit=200`);
  for (const item of page.items.filter((i) => i.kind !== 'folder')) {
    const d = await ctx.raw(session, 'GET', `/api/v1/documents/${item.id}`);
    await ctx.api(session, 'DELETE', `/api/v1/documents/${item.id}`, undefined, { headers: { 'If-Match': d.headers.etag } });
  }
  const f = await ctx.raw(session, 'GET', `/api/v1/folders/${folderId}`);
  await ctx.api(session, 'DELETE', `/api/v1/folders/${folderId}`, undefined, { headers: { 'If-Match': f.headers.etag } });
}

export default {
  name: 'pipe',
  async run(ctx) {
    const runId = randomUUID().slice(0, 8);
    const acmeFolder = await probeFolder(ctx, ctx.acme.session, runId);
    const globexFolder = await probeFolder(ctx, ctx.globex.session, runId);
    try {
      const results = await runPipe({
        // As dms_api inside one transaction with app.tenant_id set (RLS), rows as JSON.
        sql: async (text, params, { tenantId } = {}) => {
          const q = bind(text, params);
          const out = ctx.psql(
            'dms_api',
            `begin; ${tenantId ? `set local app.tenant_id = ${literal(tenantId)};` : ''} select coalesce(jsonb_agg(t), '[]'::jsonb) from (${q}) t; commit;`,
          );
          // jsonb prints on one line (json_agg would break lines between rows).
          return JSON.parse(out.pop() ?? '[]');
        },
        // PIPE jobs with their envelope tenant (pg-boss schema, read as the superuser like the database checks).
        listJobs: async () =>
          ctx
            .psql('postgres', `select name || ' ' || coalesce(data->>'tenantId', '-') from pgboss.job where name like 'ingest.%' or name like 'upload.%'`)
            .map((l) => {
              const [queue, tenantId] = l.split(' ');
              return { queue, tenantId: tenantId === '-' ? null : tenantId };
            }),
        tenants: {
          acme: { id: ctx.acme.tenantId, origin: ctx.origin('acme'), headers: headersOf(ctx.acme.session), rootFolderId: acmeFolder },
          globex: { id: ctx.globex.tenantId, origin: ctx.origin('globex'), headers: headersOf(ctx.globex.session), rootFolderId: globexFolder },
        },
      });
      for (const r of results) ctx.check(r.name, r.ok, r.details);
    } finally {
      await trashProbeFolder(ctx, ctx.acme.session, acmeFolder).catch((e) => ctx.check('pipe: clean up the acme probe folder', 'warn', e.message));
      await trashProbeFolder(ctx, ctx.globex.session, globexFolder).catch((e) => ctx.check('pipe: clean up the globex probe folder', 'warn', e.message));
    }
  },
};
