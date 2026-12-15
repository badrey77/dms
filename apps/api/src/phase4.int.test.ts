/**
 * Phase 4 CORE integration (Testcontainers Postgres + test issuer): templates and fields (T4.01), document metadata
 * with If-Match and 422 per field, template change with mapping (T4.02), tags (T4.03), links visible only when both
 * ends are readable (T4.04), metadata history from audit diffs (T4.05), events for the Phase 5 indexer.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const SHA2 = '2'.repeat(64);
const VOLUME = '00000000-0000-7000-8000-00000000f002';
const fakeIngest: IngestSubmissionPort = { submitCheckin: async () => ({ ingestJobId: newId() }) };

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port: CoreIngestPort;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};
let finance: string;
let hr: string;

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    put: (url: string) => auth(http().put(url)),
    patch: (url: string) => auth(http().patch(url)),
    delete: (url: string) => auth(http().delete(url)),
  };
};
const rightsOf = (p: PresetName) => toWireNames(PRESETS[p]);

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance', '/hr'], 'acme'],
  ['bob', 'Bob Brown', 'bob@acme.test', ['/hr'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  const mk = (slug: string, adminEmail: string) =>
    createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug, issuer: issuer.issuerFor(`t-${slug}`), secretsKey: SECRETS_KEY, adminEmail });
  acme = await mk('acme', 'admin@acme.test');
  globex = await mk('globex', 'gina@globex.example');
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values(
        [SHA1, SHA2].map((sha) => ({
          tenant_id: acme.id,
          sha256: sha,
          volume_id: VOLUME,
          storage_key: `tenants/${acme.id}/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
          size_bytes: sha === SHA1 ? 1234 : 5678,
          mime: 'application/pdf',
          scan_status: 'clean' as const,
        })),
      )
      .execute(),
  );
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
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: fakeIngest } });
  await app.init();
  port = app.get(CORE_INGEST_PORT);
  for (const [who, name, email, groups, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...groups] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  finance = await ownFolder('Finance', 'finance');
  hr = await ownFolder('HR', 'hr');
}, 180_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

/** A folder under the root with its own ACL: the group Owner, role admin Owner, ivan Viewer. */
async function ownFolder(name: string, group: string): Promise<string> {
  const id = (await as('admin').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name }).expect(201)).body.id as string;
  const [groupId, adminRole] = await acme.withTenant(async (trx) => [
    (await trx.selectFrom('group').select('id').where('name', '=', group).executeTakeFirstOrThrow()).id,
    (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id,
  ]);
  const etag = (await as('admin').get(`/api/v1/folders/${id}/acl`).expect(200)).headers.etag as string;
  await as('admin')
    .put(`/api/v1/folders/${id}/acl`)
    .set('If-Match', etag)
    .send({
      inherit: false,
      entries: [
        { principalType: 'group', principalId: groupId, rights: rightsOf('owner') },
        { principalType: 'role', principalId: adminRole, rights: rightsOf('owner') },
        { principalType: 'user', principalId: ids.ivan, rights: rightsOf('viewer') },
      ],
    })
    .expect(200);
  return id;
}

async function ingest(folderId: string, name: string, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount: 3 },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

const metaEtag = async (documentId: string, who = 'alice') => (await as(who).get(`/api/v1/documents/${documentId}/metadata`).expect(200)).headers.etag as string;
const events = (documentId: string, type: string) =>
  acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['envelope']).where('document_id', '=', documentId).where('type', '=', type).orderBy('seq').execute());
const payload = (e: { envelope: unknown }) => (e.envelope as { payload: unknown }).payload;

const INVOICE_FIELDS = [
  { label: 'Invoice no', type: 'text', required: true, validation: { regex: 'INV-\\d+' } },
  { label: 'Vendor', type: 'text' },
  { label: 'Date', type: 'date', required: true },
  { label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } },
];

let invoice: { id: string; etag: string; fields: { id: string; key: string }[] };

describe('templates and fields (T4.01)', () => {
  it('managing templates needs admin.templates', async () => {
    const r = await as('alice').post('/api/v1/templates').send({ name: 'Nope' }).expect(403);
    expect(r.body.code).toBe('PERMISSION_REQUIRED');
    expect((await as('alice').get('/api/v1/templates?status=all').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
  });

  it('the admin creates "Invoice" with typed fields; keys come from labels', async () => {
    const r = await as('admin').post('/api/v1/templates').send({ name: 'Invoice', fields: INVOICE_FIELDS }).expect(201);
    expect(r.headers.etag).toBe('W/"0"');
    expect(r.headers.location).toBe(`/api/v1/templates/${r.body.id}`);
    expect(r.body).toMatchObject({ key: 'invoice', name: 'Invoice', status: 'active', inUse: false, classificationRules: null, extractionHints: null });
    expect(r.body.fields.map((f: { key: string }) => f.key)).toEqual(['invoice_no', 'vendor', 'date', 'amount']);
    expect(r.body.fields[0]).toMatchObject({ type: 'text', required: true, validation: { regex: 'INV-\\d+' }, position: 0, retired: false, inUse: false });
    invoice = { id: r.body.id, etag: r.headers.etag as string, fields: r.body.fields };
  });

  it('rejects bad definitions (400 with paths) and duplicate names (409)', async () => {
    const bad = await as('admin')
      .post('/api/v1/templates')
      .send({ name: 'Bad', fields: [{ label: 'X', type: 'text', validation: { regex: '(a+)+' } }] })
      .expect(400);
    expect(bad.body.errors[0].path).toBe('fields.0.validation.regex');
    const sel = await as('admin').post('/api/v1/templates').send({ name: 'Bad', fields: [{ label: 'Kind', type: 'enum' }] }).expect(400);
    expect(sel.body.errors[0].path).toBe('fields.0.validation.options');
    expect((await as('admin').post('/api/v1/templates').send({ name: 'invoice' }).expect(409)).body.code).toBe('NAME_CONFLICT');
  });

  it('reorders fields with If-Match (428 / 412 / 200): Amount above Date', async () => {
    const amount = invoice.fields.find((f) => f.key === 'amount')!.id;
    const order = ['invoice_no', 'vendor', 'amount', 'date'].map((k) => invoice.fields.find((f) => f.key === k)!.id);
    await as('admin').patch(`/api/v1/templates/${invoice.id}`).send({ fieldOrder: order }).expect(428);
    await as('admin').patch(`/api/v1/templates/${invoice.id}`).set('If-Match', 'W/"7"').send({ fieldOrder: order }).expect(412);
    const r = await as('admin').patch(`/api/v1/templates/${invoice.id}`).set('If-Match', invoice.etag).send({ fieldOrder: [amount] }).expect(200);
    expect(r.body.fields.map((f: { key: string }) => f.key)).toEqual(['amount', 'invoice_no', 'vendor', 'date']);
    const r2 = await as('admin').patch(`/api/v1/templates/${invoice.id}`).set('If-Match', r.headers.etag as string).send({ fieldOrder: order }).expect(200);
    expect(r2.body.fields.map((f: { key: string; position: number }) => [f.key, f.position])).toEqual([
      ['invoice_no', 0],
      ['vendor', 1],
      ['amount', 2],
      ['date', 3],
    ]);
    invoice.etag = r2.headers.etag as string;
  });

  it('adds a field at a position and edits it; users list active templates; drafts are admin-only', async () => {
    const add = await as('admin')
      .post(`/api/v1/templates/${invoice.id}/fields`)
      .set('If-Match', invoice.etag)
      .send({ label: 'Status', type: 'enum', validation: { options: [{ value: 'open', label: 'Open' }, { value: 'paid', label: 'Paid' }] }, position: 1 })
      .expect(201);
    expect(add.body.fields.map((f: { key: string }) => f.key)).toEqual(['invoice_no', 'status_field', 'vendor', 'amount', 'date']);
    const status = add.body.fields[1];
    const upd = await as('admin')
      .patch(`/api/v1/templates/${invoice.id}/fields/${status.id}`)
      .set('If-Match', add.headers.etag as string)
      .send({ label: 'Payment status', key: 'payment_status' })
      .expect(200);
    expect(upd.body.fields[1]).toMatchObject({ key: 'payment_status', label: 'Payment status' });
    const del = await as('admin').delete(`/api/v1/templates/${invoice.id}/fields/${status.id}`).set('If-Match', upd.headers.etag as string).expect(200);
    expect(del.body.fields).toHaveLength(4);
    invoice.etag = del.headers.etag as string;

    const draft = await as('admin').post('/api/v1/templates').send({ name: 'Draft one', status: 'draft' }).expect(201);
    const list = await as('alice').get('/api/v1/templates').expect(200);
    expect(list.body.items.map((t: { name: string }) => t.name)).toEqual(['Invoice']);
    expect(list.body.items[0].fieldCount).toBe(4);
    await as('alice').get(`/api/v1/templates/${invoice.id}`).expect(200);
    await as('alice').get(`/api/v1/templates/${draft.body.id}`).expect(404);
    expect((await as('admin').get('/api/v1/templates?status=all').expect(200)).body.items).toHaveLength(2);
    await as('admin').delete(`/api/v1/templates/${draft.body.id}`).set('If-Match', draft.headers.etag as string).expect(204);
  });

  it('another tenant gets 404 for the template', async () => {
    await as('gina', globex).get(`/api/v1/templates/${invoice.id}`).expect(404);
    await as('gina', globex).patch(`/api/v1/templates/${invoice.id}`).set('If-Match', invoice.etag).send({ name: 'x' }).expect(404);
    expect((await as('gina', globex).get('/api/v1/templates').expect(200)).body.items).toEqual([]);
  });
});

describe('document metadata (T4.02) and history (T4.05)', () => {
  let doc: string;

  beforeAll(async () => {
    doc = await ingest(finance, 'ACME INV-4471');
  });

  it('a document starts without a template; metadata ETag 0', async () => {
    const r = await as('alice').get(`/api/v1/documents/${doc}/metadata`).expect(200);
    expect(r.headers.etag).toBe('W/"0"');
    expect(r.body).toMatchObject({ documentId: doc, template: null, values: {}, tags: [], updatedAt: null, metadataVersion: 0 });
    await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"0"').send({ values: { x: 1 } }).expect(422);
  });

  it('choosing Invoice keeps required fields empty; Document.template is set', async () => {
    await as('alice').put(`/api/v1/documents/${doc}/template`).send({ templateId: invoice.id }).expect(428);
    const r = await as('alice').put(`/api/v1/documents/${doc}/template`).set('If-Match', 'W/"0"').send({ templateId: invoice.id }).expect(200);
    expect(r.headers.etag).toBe('W/"1"');
    expect(r.body.template).toMatchObject({ id: invoice.id, key: 'invoice', name: 'Invoice', status: 'active' });
    expect(r.body.values).toEqual({ invoice_no: null, vendor: null, amount: null, date: null });
    const d = await as('alice').get(`/api/v1/documents/${doc}`).expect(200);
    expect(d.body.template).toMatchObject({ id: invoice.id, name: 'Invoice' });
  });

  it('422 METADATA_INVALID with errors per field (regex, required)', async () => {
    const r = await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"1"').send({ values: { invoice_no: '4471', amount: 1250.5 } }).expect(422);
    expect(r.body.code).toBe('METADATA_INVALID');
    expect(r.body.errors).toEqual([
      { path: 'values.invoice_no', field: 'invoice_no', code: 'pattern', message: 'Invoice no must match INV-\\d+' },
      { path: 'values.date', field: 'date', code: 'required', message: 'Date is required' },
    ]);
  });

  it('saves valid values; unchanged values keep the ETag; 412 stale, 428 missing; rename leaves the metadata ETag', async () => {
    const values = { invoice_no: 'INV-4471', vendor: 'Acme SA', date: '2026-10-01', amount: 1250.5 };
    const r = await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"1"').send({ values }).expect(200);
    expect(r.headers.etag).toBe('W/"2"');
    expect(r.body.values).toEqual({ invoice_no: 'INV-4471', vendor: 'Acme SA', amount: { amount: 1250.5, currency: 'EUR' }, date: '2026-10-01' });
    expect(r.body.updatedBy).toMatchObject({ id: ids.alice });
    const same = await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"2"').send({ values }).expect(200);
    expect(same.headers.etag).toBe('W/"2"');
    const stale = await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"1"').send({ values: { ...values, amount: 9 } }).expect(412);
    expect(stale.body).toMatchObject({ code: 'VERSION_CONFLICT', currentRowVersion: 2 });
    await as('alice').put(`/api/v1/documents/${doc}/metadata`).send({ values }).expect(428);
    const docEtag = (await as('alice').get(`/api/v1/documents/${doc}`).expect(200)).headers.etag as string;
    await as('alice').patch(`/api/v1/documents/${doc}`).set('If-Match', docEtag).send({ name: 'ACME INV-4471 (renamed)' }).expect(200);
    expect(await metaEtag(doc)).toBe('W/"2"');
    const ev = await events(doc, 'document.metadata_updated');
    expect(ev).toHaveLength(1);
    expect(payload(ev[0]!)).toEqual({ documentId: doc, templateId: invoice.id, changedFields: ['invoice_no', 'vendor', 'amount', 'date'], metadataVersion: 2 });
  });

  it('rights: no READ_META → 404, READ_META only → 403; other tenant → 404', async () => {
    await as('bob').get(`/api/v1/documents/${doc}/metadata`).expect(404);
    await as('bob').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"2"').send({ values: {} }).expect(404);
    await as('ivan').get(`/api/v1/documents/${doc}/metadata`).expect(200);
    expect((await as('ivan').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', 'W/"2"').send({ values: {} }).expect(403)).body.code).toBe('ACL_DENIED');
    await as('gina', globex).get(`/api/v1/documents/${doc}/metadata`).expect(404);
    await as('gina', globex).get(`/api/v1/documents/${doc}/metadata/history`).expect(404);
  });

  it('D-21: a field in use keeps its type and is retired, not deleted; a template in use is not deleted', async () => {
    let t = await as('admin').get(`/api/v1/templates/${invoice.id}`).expect(200);
    const vendor = t.body.fields.find((f: { key: string }) => f.key === 'vendor');
    expect(vendor.inUse).toBe(true);
    expect(t.body.inUse).toBe(true);
    const tag = t.headers.etag as string;
    await as('admin').patch(`/api/v1/templates/${invoice.id}/fields/${vendor.id}`).set('If-Match', tag).send({ type: 'number' }).expect(409);
    await as('admin').delete(`/api/v1/templates/${invoice.id}/fields/${vendor.id}`).set('If-Match', tag).expect(409);
    await as('admin').delete(`/api/v1/templates/${invoice.id}`).set('If-Match', tag).expect(409);
    t = await as('admin').patch(`/api/v1/templates/${invoice.id}/fields/${vendor.id}`).set('If-Match', tag).send({ retired: true }).expect(200);
    const m = await as('alice').get(`/api/v1/documents/${doc}/metadata`).expect(200);
    expect(m.body.values.vendor).toBe('Acme SA');
    const r = await as('alice')
      .put(`/api/v1/documents/${doc}/metadata`)
      .set('If-Match', m.headers.etag as string)
      .send({ values: { ...m.body.values, vendor: 'Other' } })
      .expect(422);
    expect(r.body.errors[0]).toMatchObject({ field: 'vendor', code: 'retired' });
    // Leaving the retired value out keeps it.
    const rest = { ...m.body.values } as Record<string, unknown>;
    delete rest.vendor;
    await as('alice').put(`/api/v1/documents/${doc}/metadata`).set('If-Match', m.headers.etag as string).send({ values: rest }).expect(200);
    expect((await as('alice').get(`/api/v1/documents/${doc}/metadata`).expect(200)).body.values.vendor).toBe('Acme SA');
    await as('admin').patch(`/api/v1/templates/${invoice.id}/fields/${vendor.id}`).set('If-Match', t.headers.etag as string).send({ retired: false }).expect(200);
  });

  it('changing the template moves values by mapping and same key; the rest is dropped', async () => {
    const receipt = await as('admin')
      .post('/api/v1/templates')
      .send({
        name: 'Receipt',
        fields: [
          { key: 'number', label: 'Number', type: 'text' },
          { key: 'total', label: 'Total', type: 'money', validation: { currency: 'EUR' } },
          { key: 'date', label: 'Date', type: 'date' },
          { key: 'paid', label: 'Paid', type: 'boolean', defaultValue: false },
        ],
      })
      .expect(201);
    const etag = await metaEtag(doc);
    const bad = await as('alice')
      .put(`/api/v1/documents/${doc}/template`)
      .set('If-Match', etag)
      .send({ templateId: receipt.body.id, mapping: { invoice_no: 'nope' } })
      .expect(422);
    expect(bad.body.errors[0]).toMatchObject({ field: 'nope', code: 'unknown_field' });
    const r = await as('alice')
      .put(`/api/v1/documents/${doc}/template`)
      .set('If-Match', etag)
      .send({ templateId: receipt.body.id, mapping: { invoice_no: 'number', amount: 'total' } })
      .expect(200);
    expect(r.body.template.name).toBe('Receipt');
    expect(r.body.values).toEqual({ number: 'INV-4471', total: { amount: 1250.5, currency: 'EUR' }, date: '2026-10-01', paid: false });
    const ev = await events(doc, 'document.template_changed');
    expect(payload(ev.at(-1)!)).toMatchObject({ fromTemplateId: invoice.id, toTemplateId: receipt.body.id });
    const back = await as('alice')
      .put(`/api/v1/documents/${doc}/template`)
      .set('If-Match', r.headers.etag as string)
      .send({ templateId: invoice.id, mapping: { number: 'invoice_no', total: 'amount' }, values: { vendor: 'Acme SA' } })
      .expect(200);
    expect(back.body.values).toEqual({ invoice_no: 'INV-4471', vendor: 'Acme SA', amount: { amount: 1250.5, currency: 'EUR' }, date: '2026-10-01' });
  });

  it('history: each change with field, before, after, who and when, newest first', async () => {
    const r = await as('ivan').get(`/api/v1/documents/${doc}/metadata/history`).expect(200);
    const actions = r.body.items.map((e: { action: string }) => e.action);
    expect(actions[0]).toBe('document.template_changed');
    expect(actions.at(-1)).toBe('document.template_changed');
    const first = r.body.items.at(-1);
    expect(first.changes[0]).toEqual({ field: 'template', label: 'Template', type: null, before: null, after: 'Invoice' });
    const save = r.body.items.find((e: { action: string; changes: { field: string }[] }) => e.action === 'document.metadata_updated' && e.changes.some((c) => c.field === 'invoice_no'));
    expect(save.actor).toMatchObject({ id: ids.alice, displayName: 'Alice Martin' });
    expect(save.changes).toContainEqual({ field: 'invoice_no', label: 'Invoice no', type: 'text', before: null, after: 'INV-4471' });
    expect(save.changes).toContainEqual({ field: 'amount', label: 'Amount', type: 'money', before: null, after: { amount: 1250.5, currency: 'EUR' } });
    expect(r.body.items[1].changes).toContainEqual({ field: 'vendor', label: 'Vendor', type: 'text', before: 'Acme SA', after: null });
    const page = await as('alice').get(`/api/v1/documents/${doc}/metadata/history?limit=1`).expect(200);
    expect(page.body.items).toHaveLength(1);
    const next = await as('alice').get(`/api/v1/documents/${doc}/metadata/history?limit=1&cursor=${page.body.nextCursor}`).expect(200);
    expect(next.body.items[0].id).toBe(r.body.items[1].id);
    // The Activity tab shows which fields changed, not the values.
    const act = await as('alice').get(`/api/v1/documents/${doc}/activity`).expect(200);
    const row = act.body.items.find((e: { action: string }) => e.action === 'document.metadata_updated');
    expect(row.details.fields).toBeDefined();
    expect(row.details.changes).toBeUndefined();
  });

  it('user fields must reference users of the tenant; the response resolves them', async () => {
    const t = await as('admin').post('/api/v1/templates').send({ name: 'Contract', fields: [{ label: 'Owner', type: 'user' }] }).expect(201);
    const d = await ingest(finance, 'Contract A');
    const e1 = (await as('alice').put(`/api/v1/documents/${d}/template`).set('If-Match', 'W/"0"').send({ templateId: t.body.id }).expect(200)).headers.etag as string;
    const bad = await as('alice').put(`/api/v1/documents/${d}/metadata`).set('If-Match', e1).send({ values: { owner: ids.gina } }).expect(422);
    expect(bad.body.errors[0]).toMatchObject({ field: 'owner', code: 'unknown_user' });
    const ok = await as('alice').put(`/api/v1/documents/${d}/metadata`).set('If-Match', e1).send({ values: { owner: ids.bob } }).expect(200);
    expect(ok.body.users).toEqual([{ id: ids.bob, displayName: 'Bob Brown', email: 'bob@acme.test' }]);
  });
});

describe('tags (T4.03)', () => {
  let doc: string;
  beforeAll(async () => {
    doc = await ingest(finance, 'Tagged');
  });

  it('create is idempotent by case-insensitive name; autocomplete puts prefix matches first', async () => {
    const a = await as('alice').post('/api/v1/tags').send({ name: 'paid', color: '#00AA00' }).expect(201);
    expect(a.body).toMatchObject({ name: 'paid', color: '#00aa00' });
    const b = await as('bob').post('/api/v1/tags').send({ name: 'PAID' }).expect(200);
    expect(b.body.id).toBe(a.body.id);
    await as('alice').post('/api/v1/tags').send({ name: 'unpaid' }).expect(201);
    await as('alice').post('/api/v1/tags').send({ name: 'a,b' }).expect(400);
    const list = await as('alice').get('/api/v1/tags?q=PA').expect(200);
    expect(list.body.items.map((t: { name: string }) => t.name)).toEqual(['paid', 'unpaid']);
    expect((await as('gina', globex).get('/api/v1/tags?q=pa').expect(200)).body.items).toEqual([]);
  });

  it('PUT /documents/{id}/tags sets the whole set (EDIT_META), creates unknown names, audits and emits', async () => {
    const r = await as('alice').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['q4', 'Paid', 'paid'] }).expect(200);
    expect(r.body.tags.map((t: { name: string }) => t.name)).toEqual(['paid', 'q4']);
    const r2 = await as('alice').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['q4'] }).expect(200);
    expect(r2.body.tags.map((t: { name: string }) => t.name)).toEqual(['q4']);
    await as('bob').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['x'] }).expect(404);
    await as('ivan').put(`/api/v1/documents/${doc}/tags`).send({ tags: ['x'] }).expect(403);
    const m = await as('ivan').get(`/api/v1/documents/${doc}/metadata`).expect(200);
    expect(m.body.tags.map((t: { name: string }) => t.name)).toEqual(['q4']);
    expect(m.headers.etag).toBe('W/"0"');
    const ev = await events(doc, 'document.tags_changed');
    expect(ev.map(payload)).toEqual([
      { documentId: doc, added: ['paid', 'q4'], removed: [] },
      { documentId: doc, added: [], removed: ['paid'] },
    ]);
    const h = await as('alice').get(`/api/v1/documents/${doc}/metadata/history`).expect(200);
    expect(h.body.items[0].changes).toEqual([{ field: 'tags', label: 'Tags', type: null, before: ['paid', 'q4'], after: ['q4'] }]);
  });
});

describe('links (T4.04)', () => {
  let a: string;
  let b: string;
  let c: string;
  let link: string;
  beforeAll(async () => {
    a = await ingest(finance, 'Link A');
    b = await ingest(finance, 'Link B');
    c = await ingest(hr, 'Link C (hr)');
  });

  it('alice links A → C (related); C sees it incoming; duplicates either way are 409; self is 400', async () => {
    const r = await as('alice').post(`/api/v1/documents/${a}/links`).send({ targetId: c, type: 'related' }).expect(201);
    expect(r.body).toMatchObject({ type: 'related', direction: 'outgoing', document: { id: c, name: 'Link C (hr)', mime: 'application/pdf' }, createdBy: { id: ids.alice } });
    expect(r.body.document.rights).toContain('readMeta');
    link = r.body.id;
    await as('alice').post(`/api/v1/documents/${c}/links`).send({ targetId: a, type: 'related' }).expect(409);
    await as('alice').post(`/api/v1/documents/${a}/links`).send({ targetId: a, type: 'related' }).expect(400);
    await as('alice').post(`/api/v1/documents/${b}/links`).send({ targetId: a, type: 'supersedes' }).expect(201);
    const inc = await as('alice').get(`/api/v1/documents/${c}/links`).expect(200);
    expect(inc.body.items).toMatchObject([{ id: link, direction: 'incoming', document: { id: a } }]);
    const la = await as('alice').get(`/api/v1/documents/${a}/links`).expect(200);
    expect(la.body.items.map((l: { direction: string; type: string }) => `${l.direction}:${l.type}`).sort()).toEqual(['incoming:supersedes', 'outgoing:related']);
    expect(await events(a, 'document.link_added')).toHaveLength(1);
    const h = await as('alice').get(`/api/v1/documents/${a}/metadata/history`).expect(200);
    // The Activity tab shows the link type only: the other end may be hidden from its readers.
    const act = await as('alice').get(`/api/v1/documents/${a}/activity`).expect(200);
    expect(act.body.items.find((e: { action: string }) => e.action === 'document.link_added').details).toEqual({ type: 'related' });
    expect(h.body.items[0]).toMatchObject({
      action: 'document.link_added',
      actor: { id: ids.alice },
      changes: [{ field: 'links', label: 'Links', type: null, before: null, after: 'related: Link C (hr)' }],
    });
  });

  it('a hidden end is left out of lists and is 404 on create and delete', async () => {
    expect((await as('bob').get(`/api/v1/documents/${c}/links`).expect(200)).body.items).toEqual([]);
    await as('bob').post(`/api/v1/documents/${c}/links`).send({ targetId: b, type: 'reference' }).expect(404);
    await as('bob').delete(`/api/v1/documents/${c}/links/${link}`).expect(404);
    await as('ivan').post(`/api/v1/documents/${a}/links`).send({ targetId: b, type: 'reference' }).expect(403);
    await as('gina', globex).get(`/api/v1/documents/${a}/links`).expect(404);
    await as('gina', globex).delete(`/api/v1/documents/${a}/links/${link}`).expect(404);
  });

  it('alice removes the link from either end; GET /documents?q= finds documents by name', async () => {
    await as('alice').delete(`/api/v1/documents/${c}/links/${link}`).expect(204);
    await as('alice').delete(`/api/v1/documents/${c}/links/${link}`).expect(404);
    expect((await as('alice').get(`/api/v1/documents/${c}/links`).expect(200)).body.items).toEqual([]);
    // The removal is in C's history, but only for callers who can read the other end (bob cannot read Finance).
    const hc = await as('alice').get(`/api/v1/documents/${c}/metadata/history`).expect(200);
    expect(hc.body.items[0]).toMatchObject({ action: 'document.link_removed', changes: [{ field: 'links', before: 'related: Link A', after: null }] });
    const hb = await as('bob').get(`/api/v1/documents/${c}/metadata/history`).expect(200);
    expect(hb.body.items.map((e: { action: string }) => e.action)).not.toContain('document.link_removed');
    const found = await as('alice').get('/api/v1/documents?q=link%20c').expect(200);
    expect(found.body.items.map((d: { name: string }) => d.name)).toEqual(['Link C (hr)']);
    expect((await as('bob').get('/api/v1/documents?q=link').expect(200)).body.items.map((d: { name: string }) => d.name)).toEqual(['Link C (hr)']);
  });
});
