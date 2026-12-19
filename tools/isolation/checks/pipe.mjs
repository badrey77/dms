/**
 * PIPE checks for `pnpm test:isolation` (T2.09): content and ingest isolation between two tenants.
 *
 *   import { run } from './checks/pipe.mjs';
 *   const results = await run(ctx); // [{ name, ok, details }]
 *
 * `ctx` (every field optional; a check whose inputs are missing reports ok with `details: 'skipped: …'`):
 *   sql(text, params, { tenantId })  rows as dms_api, inside a transaction with app.tenant_id set (RLS)
 *   platformSql(text, params)         rows as a role that can read `pgboss.job` (job envelopes)
 *   listJobs()                        instead of platformSql: [{ queue, tenantId }] of PIPE jobs
 *   s3.headObject(bucket, key)        true when the object exists
 *   tenants.acme / tenants.globex     { id, origin, host?, headers, rootFolderId }; headers carry the
 *                                     credentials (Authorization, or Cookie + CSRF header)
 *   request(method, url, { headers, body, host })  → { status, headers, body: Buffer }; default: node:http,
 *                                     *.localhost sent to 127.0.0.1 with the Host header kept
 *   settle()                          called while waiting for ingest jobs (in-process tests drain a queue)
 *   timeoutMs                         how long to wait for an ingest job (default 90 s)
 *
 * Contract: docs/planning/phase2-interfaces.md §11.5 (Phase 3 additions: docs/planning/phase3-interfaces.md §8.6).
 */
import http from 'node:http';
import https from 'node:https';
import { createHash, randomUUID } from 'node:crypto';

const PIPE_QUEUE = /^(ingest|upload)\./;
const PIPE_EVENTS = ['ingest.completed', 'ingest.failed', 'rendition.created', 'document.text_extracted', 'ingest.stage_changed', 'review.updated'];
const prefixOf = (key) => /(?:^|\/)tenants\/([0-9a-f-]{36})\//.exec(key ?? '')?.[1];

/** Default HTTP client: no fetch, because Node cannot resolve *.localhost everywhere. */
function nodeRequest(method, url, { headers = {}, body, host } = {}) {
  const u = new URL(url);
  const lib = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        method,
        host: u.hostname.endsWith('localhost') ? '127.0.0.1' : u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: { Host: host ?? u.host, ...headers, ...(body ? { 'content-length': body.length } : {}) },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** A one-page PDF that is unique per run (so the dedup check sees a fresh blob). */
export function uniquePdf() {
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
  ];
  let out = `%PDF-1.4\n% isolation ${randomUUID()}\n`;
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function multipart(fields, file) {
  const boundary = `----dms${randomUUID().replaceAll('-', '')}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields))
    parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(
    Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${file.filename}"\r\ncontent-type: ${file.contentType}\r\n\r\n`,
    ),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export async function run(ctx = {}) {
  const results = [];
  const add = (name, ok, details) => results.push({ name, ok: Boolean(ok), details: details ?? '' });
  const skip = (name, why) => add(name, true, `skipped: ${why}`);
  const send = ctx.request ?? nodeRequest;
  const { acme, globex } = ctx.tenants ?? {};
  const both = acme && globex ? [acme, globex] : [];

  const call = (t, method, path, { headers = {}, json, body, contentType, as } = {}) => {
    const h = { accept: 'application/json', ...(as ?? t).headers, ...headers };
    let payload = body;
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json));
      h['content-type'] = 'application/json';
    } else if (contentType) h['content-type'] = contentType;
    return send(method, `${t.origin}${path}`, { headers: h, body: payload, host: t.host });
  };
  const jsonOf = (r) => {
    try {
      return JSON.parse(r.body.toString('utf8'));
    } catch {
      return undefined;
    }
  };

  async function ingestPdf(t, pdf) {
    const { body, contentType } = multipart(
      { targetFolderId: t.rootFolderId },
      { filename: 'isolation.pdf', contentType: 'application/pdf', data: pdf },
    );
    const r = await call(t, 'POST', '/api/v1/ingest', {
      body,
      contentType,
      headers: { 'idempotency-key': randomUUID() },
    });
    if (r.status !== 202) throw new Error(`POST /ingest on ${t.origin}: ${r.status} ${r.body.toString().slice(0, 200)}`);
    const id = jsonOf(r).id;
    const deadline = Date.now() + (ctx.timeoutMs ?? 90_000);
    for (;;) {
      if (ctx.settle) await ctx.settle();
      const j = jsonOf(await call(t, 'GET', `/api/v1/ingest/${id}`));
      if (j && ['completed', 'failed', 'cancelled'].includes(j.status)) {
        if (j.status !== 'completed') throw new Error(`ingest ${id} on ${t.origin} ended ${j.status} (${j.failure?.code})`);
        return j;
      }
      if (Date.now() > deadline) throw new Error(`ingest ${id} on ${t.origin} did not finish in time`);
      await new Promise((r2) => setTimeout(r2, ctx.settle ? 0 : 500));
    }
  }

  // 1 + 3. Same PDF in both tenants → two blobs, two objects, separate prefixes. Runs first so 1 has data.
  const probeIds = {};
  {
    const name = 'pipe: same file in both tenants gives two blobs under separate prefixes';
    if (!both.length || !ctx.sql || !acme.rootFolderId || !globex.rootFolderId) skip(name, 'needs tenants with rootFolderId, and sql');
    else {
      try {
        const pdf = uniquePdf();
        const sha = createHash('sha256').update(pdf).digest('hex');
        const aj = await ingestPdf(acme, pdf);
        await ingestPdf(globex, pdf);
        Object.assign(probeIds, { jobId: aj.id, documentId: aj.documentId, uploadId: aj.items?.[0]?.uploadId });
        const rowsOf = (t) =>
          ctx.sql('select tenant_id::text as tenant_id, storage_key from file_blob where sha256 = $1', [sha], { tenantId: t.id });
        const [a, g] = [await rowsOf(acme), await rowsOf(globex)];
        const problems = [];
        if (a.length !== 1 || g.length !== 1) problems.push(`rows acme=${a.length} globex=${g.length}`);
        else {
          if (a[0].storage_key === g[0].storage_key) problems.push('same storage key');
          if (prefixOf(a[0].storage_key) !== acme.id) problems.push(`acme key ${a[0].storage_key}`);
          if (prefixOf(g[0].storage_key) !== globex.id) problems.push(`globex key ${g[0].storage_key}`);
          if (ctx.s3?.headObject) {
            const bucket = ctx.primaryBucket ?? 'dms-primary';
            for (const k of [a[0].storage_key, g[0].storage_key])
              if (!(await ctx.s3.headObject(bucket, k))) problems.push(`object missing: ${k}`);
          }
        }
        add(name, problems.length === 0, problems.length ? problems.join('; ') : `sha256 ${sha.slice(0, 12)}…: 2 blobs`);
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }

  // 1. Object keys are tenant-prefixed (originals, renditions through file_blob, staging).
  {
    const name = 'pipe: every object key is under the tenant prefix';
    if (!both.length || !ctx.sql) skip(name, 'needs tenants and sql');
    else {
      try {
        const bad = [];
        let n = 0;
        for (const t of both) {
          const rows = await ctx.sql(
            'select storage_key as k from file_blob union all select staging_key from upload',
            [],
            { tenantId: t.id },
          );
          n += rows.length;
          for (const r of rows) if (prefixOf(r.k) !== t.id) bad.push(`${t.id.slice(0, 8)}: ${r.k}`);
        }
        add(name, bad.length === 0 && n > 0, bad.length ? bad.slice(0, 5).join('; ') : `${n} keys`);
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }

  // 2. Presigned upload URLs only cover the caller's tenant prefix.
  {
    const name = 'pipe: presigned upload URLs only cover the caller tenant prefix';
    if (!both.length) skip(name, 'needs tenants');
    else {
      const bad = [];
      try {
        for (const [t, other] of [
          [acme, globex],
          [globex, acme],
        ]) {
          for (const size of [10, 80 * 1024 * 1024]) {
            const r = await call(t, 'POST', '/api/v1/uploads', {
              json: { filename: 'p.pdf', size, contentType: 'application/pdf' },
              headers: { 'idempotency-key': randomUUID() },
            });
            const body = jsonOf(r);
            if (r.status !== 201 || !body?.target) {
              bad.push(`${t.origin} POST /uploads (${size} B) → ${r.status}`);
              continue;
            }
            const urls = body.target.kind === 'multipart' ? body.target.parts.map((p) => p.url) : [body.target.request.url];
            for (const url of urls.map((u) => decodeURIComponent(u))) {
              if (prefixOf(url) !== t.id || url.includes(other.id)) bad.push(`${t.origin}: ${url.split('?')[0]}`);
            }
          }
        }
        add(name, bad.length === 0, bad.join('; ') || 'single and multipart targets checked');
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }

  // 4. tenantId on PIPE jobs and outbox events.
  {
    const name = 'pipe: tenantId on every pg-boss job of the ingest/upload queues';
    if (!ctx.listJobs && !ctx.platformSql) skip(name, 'needs listJobs or platformSql');
    else {
      try {
        const jobs = ctx.listJobs
          ? await ctx.listJobs()
          : (
              await ctx.platformSql(
                "select name as queue, data->>'tenantId' as \"tenantId\" from pgboss.job where name like 'ingest.%' or name like 'upload.%'",
                [],
              )
            ).map((r) => ({ queue: r.queue, tenantId: r.tenantId }));
        const pipe = jobs.filter((j) => PIPE_QUEUE.test(j.queue));
        const missing = pipe.filter((j) => !j.tenantId);
        add(name, missing.length === 0 && pipe.length > 0, missing.length ? `${missing.length}/${pipe.length} without tenantId (${missing[0].queue})` : `${pipe.length} jobs`);
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }
  {
    const name = 'pipe: tenant_id and envelope tenantId on every PIPE outbox event';
    if (!both.length || !ctx.sql) skip(name, 'needs tenants and sql');
    else {
      try {
        const bad = [];
        let n = 0;
        for (const t of both) {
          // Counted in SQL: a seeded stack holds thousands of events, more than the docker exec output buffer.
          const [agg] = await ctx.sql(
            `select count(*)::int as n,
                    coalesce(json_agg(json_build_object('type', type, 'row', tenant_id::text, 'env', envelope->>'tenantId'))
                      filter (where tenant_id::text <> $2 or (envelope->>'tenantId') is distinct from $2), '[]') as bad
               from outbox_event where type = any($1)`,
            [PIPE_EVENTS, t.id],
            { tenantId: t.id },
          );
          n += Number(agg?.n ?? 0);
          const wrong = typeof agg?.bad === 'string' ? JSON.parse(agg.bad) : (agg?.bad ?? []);
          for (const r of wrong.slice(0, 5)) bad.push(`${r.type}: row ${r.row}, envelope ${r.env}`);
        }
        add(name, bad.length === 0 && n > 0, bad.slice(0, 5).join('; ') || `${n} events`);
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }

  // 5. acme ids on the globex host → 404/401, with globex and with acme credentials.
  {
    const name = 'pipe: acme upload/ingest/content ids answer 404 or 401 on the globex host';
    if (!both.length || !probeIds.jobId) skip(name, 'needs the ingested acme document from the dedup check');
    else {
      const { uploadId, jobId, documentId } = probeIds;
      const probes = [
        ['GET', `/api/v1/uploads/${uploadId}`],
        ['POST', `/api/v1/uploads/${uploadId}/complete`],
        ['GET', `/api/v1/ingest/${jobId}`],
        ['POST', `/api/v1/ingest/${jobId}/retry`],
        ['POST', `/api/v1/ingest/${jobId}/cancel`],
        ['GET', `/api/v1/documents/${documentId}/content`],
        ['GET', `/api/v1/documents/${documentId}/content?disposition=attachment`],
        // Phase 3 (T3.23): the ranged inline stream, the normalized PDF and the page text.
        ['GET', `/api/v1/documents/${documentId}/content?disposition=inline`],
        ['GET', `/api/v1/documents/${documentId}/renditions/normalized_pdf`],
        ['GET', `/api/v1/documents/${documentId}/pages/1/text`],
        ['GET', `/api/v1/documents/${documentId}/pages/1`],
        ['GET', `/api/v1/documents/${documentId}/thumbnail`],
        ['GET', `/api/v1/documents/${documentId}/renditions`],
      ];
      const leaks = [];
      try {
        for (const [method, path] of probes) {
          for (const creds of [globex, acme]) {
            const r = await call(globex, method, path, {
              as: creds,
              ...(method === 'POST' && { json: {}, headers: { 'idempotency-key': randomUUID() } }),
            });
            if (![401, 404].includes(r.status)) leaks.push(`${method} ${path} (${creds === acme ? 'acme' : 'globex'} creds) → ${r.status}`);
          }
        }
        // Phase 8 (T8.23): the admin monitor is tenant scoped too. A foreign job id is never found (404), a caller
        // without admin.pipeline is refused (403), and the listing of globex never contains an acme job.
        const adminProbes = [
          ['POST', `/api/v1/admin/jobs/${jobId}/retry`],
          ['POST', `/api/v1/admin/jobs/${jobId}/cancel`],
        ];
        for (const [method, path] of adminProbes) {
          for (const creds of [globex, acme]) {
            const r = await call(globex, method, path, {
              as: creds,
              json: {},
              headers: { 'idempotency-key': randomUUID() },
            });
            if (![401, 403, 404].includes(r.status)) leaks.push(`${method} ${path} (${creds === acme ? 'acme' : 'globex'} creds) → ${r.status}`);
          }
        }
        for (const creds of [globex, acme]) {
          const r = await call(globex, 'GET', '/api/v1/admin/jobs?limit=200', { as: creds });
          if (r.status === 200 && r.body.toString().includes(jobId)) leaks.push(`GET /api/v1/admin/jobs lists the acme job (${creds === acme ? 'acme' : 'globex'} creds)`);
          else if (![200, 401, 403].includes(r.status)) leaks.push(`GET /api/v1/admin/jobs → ${r.status}`);
          const st = await call(globex, 'GET', '/api/v1/admin/pipeline/stats', { as: creds });
          if (![200, 401, 403].includes(st.status)) leaks.push(`GET /api/v1/admin/pipeline/stats → ${st.status}`);
        }
        add(name, leaks.length === 0, leaks.join('; ') || `${probes.length * 2 + 8} requests`);
      } catch (e) {
        add(name, false, e.message);
      }
    }
  }
  return results;
}
