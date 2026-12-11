/**
 * Perf smoke (T3.04): 100k documents in a Testcontainers Postgres (never the demo stack), then p95 of
 * `GET /folders/{id}/children` (< 200 ms) and `GET /documents/{id}` (< 100 ms) through the whole Nest app as a
 * non-admin user whose rights come from a group ACL. Run with `pnpm perf:smoke` (not part of test / test:int).
 *
 * Shape: root / Perf / 100 folders × 1,000 documents (inheriting the Perf ACL: group finance Owner), plus one
 * "Big" folder of 10,000 documents paged deep with the cursor. 2% of the documents are checked out.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { PRESETS, toWireNames } from '@dms/domain/rights';
import { createLogger } from '@dms/observability';
import { Db, sql } from '@dms/db';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from '../bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA = 'a'.repeat(64);
const FOLDERS = 100;
const DOCS_PER_FOLDER = 1_000;
const BIG = 10_000;
const SAMPLES = Number(process.env.PERF_SAMPLES ?? 300);
const CHILDREN_P95_MS = 200;
const GET_DOCUMENT_P95_MS = 100;

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
const folders: string[] = [];
let big: string;
let total = 0;

const http = () => request(app.getHttpServer());
const as = (who: string) => ({
  get: (url: string) => http().get(url).set('Host', `${acme.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`),
  post: (url: string) => http().post(url).set('Host', `${acme.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`),
  put: (url: string) => http().put(url).set('Host', `${acme.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`),
});

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY, adminEmail: 'admin@acme.test' });
  const env = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    METRICS_ENABLED: 'false',
    DATABASE_URL: db.url('dms_api'),
    DATABASE_URL_PLATFORM: db.url('dms_platform'),
    DATABASE_URL_OWNER: db.url('dms_owner'),
    KEYCLOAK_PUBLIC_URL: issuer.baseUrl,
    KEYCLOAK_INTERNAL_URL: issuer.baseUrl,
    SECRETS_KEY,
  });
  app = await createApp({ env, logger: createLogger({ service: 'perf', level: 'silent' }) });
  await app.init();
  for (const [who, groups] of [
    ['admin', []],
    ['alice', ['/finance']],
  ] as const) {
    tokens[who] = await issuer.accessToken('t-acme', { subject: `${who}-sub`, name: who, email: `${who}@acme.test`, groups: [...groups] });
    ids[who] = (await as(who).get('/api/v1/me').expect(200)).body.user.id;
  }

  // Folders through the API (paths, ACLs), documents in bulk SQL (RLS on: as dms_api inside the tenant).
  const perf = (await as('admin').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Perf' }).expect(201)).body.id as string;
  const [finance, adminRole] = await acme.withTenant(async (trx) => [
    (await trx.selectFrom('group').select('id').where('name', '=', 'finance').executeTakeFirstOrThrow()).id,
    (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id,
  ]);
  const etag = (await as('admin').get(`/api/v1/folders/${perf}/acl`).expect(200)).headers.etag as string;
  await as('admin')
    .put(`/api/v1/folders/${perf}/acl`)
    .set('If-Match', etag)
    .send({ inherit: false, entries: [
        { principalType: 'group', principalId: finance, rights: toWireNames(PRESETS.owner) },
        { principalType: 'role', principalId: adminRole, rights: toWireNames(PRESETS.owner) },
      ],
    })
    .expect(200);
  for (let i = 0; i < FOLDERS; i++) {
    folders.push((await as('admin').post('/api/v1/folders').send({ parentId: perf, name: `Folder ${String(i).padStart(3, '0')}` }).expect(201)).body.id as string);
  }
  big = (await as('admin').post('/api/v1/folders').send({ parentId: perf, name: 'Big' }).expect(201)).body.id as string;

  const started = Date.now();
  await acme.withTenant(async (trx) => {
    await trx
      .insertInto('file_blob')
      .values({ tenant_id: acme.id, sha256: SHA, volume_id: '00000000-0000-7000-8000-00000000f002', storage_key: `tenants/${acme.id}/sha256/aa/aa/${SHA}`, size_bytes: 4096, mime: 'application/pdf', scan_status: 'clean' })
      .execute();
  });
  const batches: { folder: string; n: number; offset: number }[] = [];
  folders.forEach((f, i) => batches.push({ folder: f, n: DOCS_PER_FOLDER, offset: i * DOCS_PER_FOLDER }));
  batches.push({ folder: big, n: BIG, offset: FOLDERS * DOCS_PER_FOLDER });
  for (const b of batches) {
    await acme.withTenant(async (trx) => {
      await sql`
        insert into document (tenant_id, id, folder_id, name, status, current_version_id, acl_id, acl_inherited, created_by)
        select app_current_tenant(), ${u('d')}, f.id, 'Document ' || lpad(g::text, 6, '0') || '.pdf', 'active',
               ${u('v')}, f.acl_id, true, ${ids.admin}::uuid
          from generate_series(${b.offset + 1}::int, ${b.offset + b.n}::int) g, folder f where f.id = ${b.folder}::uuid`.execute(trx);
      await sql`
        insert into document_version (tenant_id, id, document_id, version_no, original_blob_sha256, mime, size_bytes, original_filename, page_count, source, created_by)
        select app_current_tenant(), ${u('v')}, ${u('d')}, 1, ${SHA}, 'application/pdf', 4096,
               'Document ' || g || '.pdf', 3, 'ingest', ${ids.admin}::uuid
          from generate_series(${b.offset + 1}::int, ${b.offset + b.n}::int) g`.execute(trx);
      await sql`
        insert into document_lock (tenant_id, id, document_id, locked_by, expires_at)
        select app_current_tenant(), ${u('l')}, ${u('d')}, ${ids.alice}::uuid, now() + interval '7 days'
          from generate_series(${b.offset + 1}::int, ${b.offset + b.n}::int) g where g % 50 = 0`.execute(trx);
    });
    total += b.n;
  }
  // ANALYZE needs the table owner (as dms_api it is skipped with a warning); autovacuum does this in production.
  const owner = Db.connect({ connectionString: db.url('dms_owner'), max: 1 });
  try {
    await owner.tx({ tenantId: acme.id }, async (trx) => {
      for (const t of ['document', 'document_version', 'document_lock', 'folder', 'acl', 'acl_entry']) await sql`analyze ${sql.table(t)}`.execute(trx);
    });
  } finally {
    await owner.destroy();
  }
  console.log(`[perf] seeded ${total} documents in ${Date.now() - started} ms`);
}, 600_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

/** A valid v4-shaped UUID derived from md5(prefix || g), so documents and versions can refer to each other. */
const u = (prefix: string) => sql.raw(`(overlay(overlay(md5('${prefix}' || g) placing '4' from 13) placing '8' from 17))::uuid`);

function p95(samples: number[]): number {
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!;
}

async function timed(fn: () => Promise<unknown>): Promise<number> {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}

function report(name: string, samples: number[]): number {
  const s = [...samples].sort((a, b) => a - b);
  const v = p95(samples);
  console.log(`[perf] ${name}: n=${s.length} p50=${s[Math.floor(s.length / 2)]!.toFixed(1)} ms p95=${v.toFixed(1)} ms max=${s.at(-1)!.toFixed(1)} ms`);
  return v;
}

describe('perf smoke (T3.04): 100k documents', () => {
  it('has 100k+ documents', async () => {
    const n = await acme.withTenant(async (trx) => (await sql<{ n: string }>`select count(*) as n from document`.execute(trx)).rows[0]!.n);
    expect(Number(n)).toBeGreaterThanOrEqual(100_000);
  });

  it(`GET /folders/{id}/children p95 < ${CHILDREN_P95_MS} ms (first pages and deep cursor pages)`, async () => {
    // Warm-up (JIT, pools, ACL cache) is not measured.
    for (let i = 0; i < 20; i++) await as('alice').get(`/api/v1/folders/${folders[i % FOLDERS]}/children?limit=50`).expect(200);
    const samples: number[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < SAMPLES; i++) {
      if (i % 3 === 2) {
        // Walk the 10k folder page by page (cursor pagination stays flat).
        const url: string = `/api/v1/folders/${big}/children?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        let next: string | null = null;
        samples.push(
          await timed(async () => {
            const r = await as('alice').get(url).expect(200);
            next = r.body.nextCursor as string | null;
          }),
        );
        cursor = next;
      } else {
        samples.push(await timed(() => as('alice').get(`/api/v1/folders/${folders[(i * 7) % FOLDERS]}/children?limit=50`).expect(200)));
      }
    }
    expect(report('children', samples)).toBeLessThan(CHILDREN_P95_MS);
  });

  it(`GET /documents/{id} p95 < ${GET_DOCUMENT_P95_MS} ms`, async () => {
    const docIds = await acme.withTenant(async (trx) => (await sql<{ id: string }>`select id from document order by random() limit ${SAMPLES}`.execute(trx)).rows.map((r) => r.id));
    for (let i = 0; i < 20; i++) await as('alice').get(`/api/v1/documents/${docIds[i]}`).expect(200);
    const samples: number[] = [];
    for (const id of docIds) samples.push(await timed(() => as('alice').get(`/api/v1/documents/${id}`).expect(200)));
    expect(report('get document', samples)).toBeLessThan(GET_DOCUMENT_P95_MS);
  });

  it('GET /documents?checkedOutBy=me and GET /me/recent-documents stay fast at this size', async () => {
    const lists: number[] = [];
    for (let i = 0; i < 30; i++) lists.push(await timed(() => as('alice').get('/api/v1/documents?checkedOutBy=me&limit=50').expect(200)));
    for (let i = 0; i < 30; i++) lists.push(await timed(() => as('alice').get('/api/v1/me/recent-documents').expect(200)));
    expect(report('checkedOutBy=me + recent-documents', lists)).toBeLessThan(CHILDREN_P95_MS);
  });
});
