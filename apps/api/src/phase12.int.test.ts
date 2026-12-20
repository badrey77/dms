/**
 * Phase 12 CORE integration (Testcontainers Postgres + test issuer): workflow definitions (T12.02), the runtime with auto-start on
 * filing and manual start (T12.03), the tasks API with group queues, claims and comments (T12.04), parallel steps and restarts
 * after a rejection (T12.05), isolation, audit and outbox. The pure engine is covered by packages/domain/src/workflow.test.ts.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { CORE_INGEST_PORT, RealtimeNotifier, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { Db, sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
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
const groups: Record<string, string> = {};
const folders: Record<string, string> = {};
let invoiceTemplate = '';
let adminRole = '';

const http = () => request(app.getHttpServer());
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', `${t.domain}:8080`).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    patch: (url: string) => auth(http().patch(url)),
    delete: (url: string) => auth(http().delete(url)),
    put: (url: string) => auth(http().put(url)),
  };
};
const rightsOf = (p: PresetName) => toWireNames(PRESETS[p]);

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance'], 'acme'],
  ['bob', 'Bob Clerk', 'bob@acme.test', ['/finance'], 'acme'],
  ['maria', 'Maria Manager', 'maria@acme.test', ['/managers'], 'acme'],
  ['vic', 'Vic Viewer', 'vic@acme.test', ['/viewers'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

const task = (title: string, assignee: unknown, outcomes: unknown, extra: Record<string, unknown> = {}) => ({ type: 'task', title, assignee, outcomes, ...extra });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function invoiceDef(over: Record<string, unknown> = {}): any {
  return {
    key: 'invoice-approval',
    name: 'Invoice approval',
    trigger: { templateKey: 'invoice' },
    start: 'review',
    steps: {
      review: task(
        'Review invoice {invoiceNo}',
        { type: 'group', id: groups.finance },
        { approve: { next: [{ when: { '>': [{ var: 'amount' }, 1000] }, next: 'manager' }, { next: 'approved' }] }, reject: { next: 'rejected', commentRequired: true } },
        { dueIn: 'P2D', name: 'Review' },
      ),
      manager: task('Manager approval {invoiceNo}', { type: 'user', id: ids.maria }, { approve: { next: 'approved' }, reject: { next: 'rejected', commentRequired: true } }, { name: 'Manager approval' }),
      approved: { type: 'end', result: 'approved' },
      rejected: { type: 'end', result: 'rejected' },
    },
    ...over,
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  issuer = await TestIssuer.start();
  acme = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'acme', issuer: issuer.issuerFor('t-acme'), secretsKey: SECRETS_KEY, adminEmail: 'admin@acme.test' });
  globex = await createTestTenant({ platformUrl: db.url('dms_platform'), apiUrl: db.url('dms_api'), slug: 'globex', issuer: issuer.issuerFor('t-globex'), secretsKey: SECRETS_KEY, adminEmail: 'gina@globex.example' });
  await acme.withTenant((trx) =>
    trx
      .insertInto('file_blob')
      .values({ tenant_id: acme.id, sha256: SHA1, volume_id: VOLUME, storage_key: `tenants/${acme.id}/sha256/11/11/${SHA1}`, size_bytes: 1234, mime: 'application/pdf', scan_status: 'clean' as const })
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
    KEYCLOAK_ADMIN_URL: issuer.baseUrl,
    SECRETS_KEY,
  });
  app = await createApp({ env, logger: createLogger({ service: 'test', level: 'silent' }), pipe: { ingestSubmission: fakeIngest } });
  await app.init();
  port = app.get(CORE_INGEST_PORT);
  for (const [who, name, email, gs, slug] of USERS) {
    const t = slug === 'acme' ? acme : globex;
    tokens[who] = await issuer.accessToken(`t-${slug}`, { subject: `${who}-sub`, name, email, groups: [...gs] });
    ids[who] = (await as(who, t).get('/api/v1/me').expect(200)).body.user.id;
  }
  await acme.withTenant(async (trx) => {
    for (const g of await trx.selectFrom('group').select(['id', 'name']).execute()) groups[g.name] = g.id;
  });
  adminRole = await acme.withTenant(async (trx) => (await trx.selectFrom('role').select('id').where('key', '=', 'admin').executeTakeFirstOrThrow()).id);
  const entry = (principalType: string, principalId: string, p: PresetName = 'owner') => ({ principalType, principalId, rights: rightsOf(p) });
  folders.finance = await folder('Finance', [entry('group', groups.finance!), entry('role', adminRole), entry('group', groups.managers!, 'reader'), entry('group', groups.viewers!, 'viewer')]);
  const tpl = await as('admin')
    .post('/api/v1/templates')
    .send({
      name: 'Invoice',
      fields: [
        { label: 'Invoice no', type: 'text', required: true },
        { label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } },
      ],
    })
    .expect(201);
  invoiceTemplate = tpl.body.id as string;
}, 600_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

async function folder(name: string, entries: unknown[]): Promise<string> {
  const id = (await as('admin').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name }).expect(201)).body.id as string;
  const etag = (await as('admin').get(`/api/v1/folders/${id}/acl`).expect(200)).headers.etag as string;
  await as('admin').put(`/api/v1/folders/${id}/acl`).set('If-Match', etag).send({ inherit: false, entries }).expect(200);
  return id;
}

/** Registers a document, optionally sets Invoice metadata while it is processing, then files it (the auto-start point). */
async function file(name: string, invoice?: { no: string; amount: number }, by = 'alice'): Promise<string> {
  const jobId = newId();
  const reg = await acme.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId: folders.finance!, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: `${name}.pdf`, pageCount: 1 },
      profile: 'minimal',
    }),
  );
  await acme.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  if (invoice) {
    const t = await as(by).put(`/api/v1/documents/${reg.documentId}/template`).set('If-Match', 'W/"0"').send({ templateId: invoiceTemplate }).expect(200);
    await as(by)
      .put(`/api/v1/documents/${reg.documentId}/metadata`)
      .set('If-Match', t.headers.etag as string)
      .send({ values: { invoice_no: invoice.no, amount: invoice.amount } })
      .expect(200);
  }
  await acme.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

const status = async (doc: string) => (await as('alice').get(`/api/v1/documents/${doc}`).expect(200)).body.status as string;
const defs = async () => (await as('admin').get('/api/v1/workflow-defs?versions=all').expect(200)).body.items as { id: string; key: string; version: number; enabled: boolean }[];
interface T {
  id: string;
  title: string;
  status: string;
  rowVersion: number;
  canComplete: boolean;
  canClaim: boolean;
  dueAt: string | null;
  outcomes: { key: string; commentRequired: boolean }[];
}
const tasksOf = async (who: string, qs = 'view=mine') =>
  (await as(who).get(`/api/v1/tasks?${qs}`).expect(200)).body as { items: T[]; counts: { mine: number; queue: number; overdue: number }; nextCursor: string | null };
interface Run {
  id: string;
  status: string;
  result: string | null;
  runNo: number;
  history: { kind: string; outcome: string | null; comment: string | null; actor: { id: string } | null }[];
  tasks: T[];
  canCancel: boolean;
}
const instances = async (doc: string, who = 'alice') => (await as(who).get(`/api/v1/documents/${doc}/workflows`).expect(200)).body.items as Run[];

// ---- the dev clock (T13.01) does not exist without DEV_CLOCK=1 (this suite runs without it) ----

describe('dev clock without DEV_CLOCK', () => {
  it('POST /api/v1/dev/clock is 404', async () => {
    await as('admin').post('/api/v1/dev/clock').send({ offset: '+3d' }).expect(404);
  });
});

// ---- definitions (T12.02) ----

describe('workflow definitions (T12.02)', () => {
  it('managing definitions needs admin.workflows', async () => {
    expect((await as('alice').post('/api/v1/workflow-defs').send({ definition: invoiceDef() }).expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    await as('alice').post('/api/v1/workflow-defs/validate').send({ definition: invoiceDef() }).expect(403);
  });

  it('rejects invalid definitions with paths (schema, graph, references)', async () => {
    const bad = invoiceDef();
    bad.steps.review.outcomes.reject.next = 'ghost';
    const r1 = await as('admin').post('/api/v1/workflow-defs').send({ definition: bad }).expect(400);
    expect(r1.body.code).toBe('VALIDATION_FAILED');
    expect(r1.body.errors).toEqual([{ path: 'steps.review.outcomes.reject.next', message: 'Unknown step "ghost"' }]);

    const unknownUser = invoiceDef();
    unknownUser.steps.manager.assignee = { type: 'user', id: newId() };
    const r2 = await as('admin').post('/api/v1/workflow-defs').send({ definition: unknownUser }).expect(400);
    expect(r2.body.errors[0].path).toBe('steps.manager.assignee.id');

    const noTemplate = invoiceDef({ trigger: { templateKey: 'nope' } });
    expect((await as('admin').post('/api/v1/workflow-defs').send({ definition: noTemplate }).expect(400)).body.errors[0].path).toBe('trigger.templateKey');

    const badLogic = invoiceDef();
    badLogic.steps.review.outcomes.approve.next = [{ when: { bogus: [1] }, next: 'approved' }, { next: 'approved' }];
    expect((await as('admin').post('/api/v1/workflow-defs').send({ definition: badLogic }).expect(400)).body.errors[0].path).toMatch(/^steps\.review\.outcomes\.approve\.next/);

    const v = await as('admin').post('/api/v1/workflow-defs/validate').send({ definition: bad }).expect(200);
    expect(v.body).toEqual({ valid: false, errors: [{ path: 'steps.review.outcomes.reject.next', message: 'Unknown step "ghost"' }] });
    expect((await as('admin').post('/api/v1/workflow-defs/validate').send({ definition: invoiceDef() }).expect(200)).body).toEqual({ valid: true, errors: [] });
    expect(await defs()).toEqual([]);
  });

  it('publishes immutable versions; one version per key is enabled', async () => {
    const v1 = await as('admin').post('/api/v1/workflow-defs').send({ definition: invoiceDef() }).expect(201);
    expect(v1.headers.etag).toBe('W/"0"');
    expect(v1.body).toMatchObject({ key: 'invoice-approval', version: 1, enabled: true, triggerTemplateKey: 'invoice', autoStart: true, stepCount: 4, runningInstances: 0 });
    const v2 = await as('admin')
      .post('/api/v1/workflow-defs')
      .send({ definition: invoiceDef({ name: 'Invoice approval (v2)' }), enabled: false })
      .expect(201);
    expect(v2.body).toMatchObject({ version: 2, enabled: false });
    expect((await defs()).map((d) => [d.version, d.enabled])).toEqual([[1, true], [2, false]]);
    // GET returns the stored definition unchanged; there is no update route
    expect((await as('admin').get(`/api/v1/workflow-defs/${v1.body.id}`).expect(200)).body.definition.steps.review.dueIn).toBe('P2D');
    await as('admin').put(`/api/v1/workflow-defs/${v1.body.id}`).send({}).expect(404);
    // enabling v2 disables v1; If-Match is checked when sent
    await as('admin').post(`/api/v1/workflow-defs/${v2.body.id}/enable`).set('If-Match', 'W/"9"').expect(412);
    const en = await as('admin').post(`/api/v1/workflow-defs/${v2.body.id}/enable`).set('If-Match', v2.headers.etag as string).expect(200);
    expect(en.body.enabled).toBe(true);
    expect((await defs()).map((d) => [d.version, d.enabled])).toEqual([[1, false], [2, true]]);
    await as('admin').post(`/api/v1/workflow-defs/${v1.body.id}/enable`).expect(200);
    expect((await defs()).map((d) => [d.version, d.enabled])).toEqual([[1, true], [2, false]]);
  });

  it('signed-in users list enabled definitions without the definition body; latest per key by default', async () => {
    const r = await as('alice').get('/api/v1/workflow-defs').expect(200);
    expect(r.body.items.map((d: { version: number }) => d.version)).toEqual([1]);
    expect(r.body.items[0].definition).toBeUndefined();
    const admin = await as('admin').get('/api/v1/workflow-defs').expect(200);
    expect(admin.body.items.map((d: { version: number }) => d.version)).toEqual([2]);
    await as('alice').get(`/api/v1/workflow-defs/${r.body.items[0].id}`).expect(403);
  });

  it('is invisible to other workspaces', async () => {
    const d = (await defs())[0]!;
    await as('gina', globex).get(`/api/v1/workflow-defs/${d.id}`).expect(404);
    await as('gina', globex).post(`/api/v1/workflow-defs/${d.id}/disable`).expect(404);
    expect((await as('gina', globex).get('/api/v1/workflow-defs').expect(200)).body.items).toEqual([]);
  });
});

// ---- auto-start, tasks, approvals (T12.03, T12.04) ----

describe('the invoice approval (demo script)', () => {
  let doc = '';
  let first: T;

  it('filing an Invoice starts the workflow: the document is In workflow and the group queue has the task', async () => {
    doc = await file('acme-4800', { no: 'INV-4800', amount: 4800 });
    expect(await status(doc)).toBe('in_workflow');
    const [run] = await instances(doc);
    expect(run).toMatchObject({ status: 'running', runNo: 1, canCancel: true });
    expect(run!.tasks).toHaveLength(1);
    expect(run!.history.map((h) => h.kind)).toEqual(['started', 'task_created']);
    // group task: in the queue of every finance member, not in "mine"
    expect((await tasksOf('alice')).items).toEqual([]);
    const q = await tasksOf('alice', 'view=queue');
    expect(q.counts).toMatchObject({ mine: 0, queue: 1 });
    first = q.items[0]!;
    expect(first).toMatchObject({ title: 'Review invoice INV-4800', status: 'open', canClaim: true, canComplete: true });
    expect(first.dueAt && Date.parse(first.dueAt) > Date.now() + 40 * 3_600_000).toBe(true);
    expect((await tasksOf('bob', 'view=queue')).items.map((t) => t.id)).toEqual([first.id]);
    expect((await tasksOf('maria', 'view=queue')).items).toEqual([]);
  });

  it('claiming moves it to "mine"; another member gets TASK_CLAIMED; release puts it back', async () => {
    const c = await as('alice').post(`/api/v1/tasks/${first.id}/claim`).expect(200);
    expect(c.body).toMatchObject({ claimedByMe: true, canComplete: true });
    await as('alice').post(`/api/v1/tasks/${first.id}/claim`).expect(200); // idempotent
    expect((await as('bob').post(`/api/v1/tasks/${first.id}/claim`).expect(409)).body.code).toBe('TASK_CLAIMED');
    expect((await as('bob').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'approve' }).expect(409)).body.code).toBe('TASK_CLAIMED');
    await as('bob').post(`/api/v1/tasks/${first.id}/release`).expect(409);
    expect((await tasksOf('alice')).items.map((t) => t.id)).toEqual([first.id]);
    expect((await tasksOf('bob', 'view=queue')).items).toEqual([]);
    expect((await tasksOf('bob', 'view=all')).items.map((t) => t.id)).toEqual([first.id]);
    const r = await as('alice').post(`/api/v1/tasks/${first.id}/release`).expect(200);
    expect(r.body.claimedBy).toBeNull();
    expect((await tasksOf('bob', 'view=queue')).items.map((t) => t.id)).toEqual([first.id]);
  });

  it('only assignees complete; outcomes are validated; comments work', async () => {
    expect((await as('maria').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'approve' }).expect(403)).body.code).toBe('TASK_NOT_ELIGIBLE');
    expect((await as('vic').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'approve' }).expect(403)).body.code).toBe('TASK_NOT_ELIGIBLE');
    await as('alice').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'maybe' }).expect(400);
    await as('alice').post(`/api/v1/tasks/${first.id}/complete`).send({}).expect(400);
    await as('alice').post(`/api/v1/tasks/${first.id}/complete`).set('If-Match', 'W/"99"').send({ outcome: 'approve' }).expect(412);
    const c = await as('maria').post(`/api/v1/tasks/${first.id}/comments`).send({ body: 'looks big' }).expect(201);
    expect(c.body).toMatchObject({ body: 'looks big', author: { id: ids.maria } });
    await as('alice').post(`/api/v1/tasks/${first.id}/comments`).send({ body: '   ' }).expect(400);
    const d = await as('alice').get(`/api/v1/tasks/${first.id}`).expect(200);
    expect(d.headers.etag).toMatch(/^W\/"\d+"$/);
    expect(d.body.comments.map((x: { body: string }) => x.body)).toEqual(['looks big']);
    expect(d.body.document).toMatchObject({ id: doc, name: 'acme-4800', status: 'in_workflow', templateName: 'Invoice', fields: { invoice_no: 'INV-4800', amount: { amount: 4800, currency: 'EUR' } } });
    expect(d.body.outcomes.map((o: { key: string; commentRequired: boolean }) => [o.key, o.commentRequired])).toEqual([['approve', false], ['reject', true]]);
  });

  it('alice approves with a comment; amount over 1000 creates the manager task for maria', async () => {
    const r = await as('alice').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'approve', comment: 'ok' }).expect(200);
    expect(r.body).toMatchObject({ status: 'completed', outcome: 'approve', comment: 'ok', completedBy: { id: ids.alice }, instanceStatus: 'running' });
    expect((await as('alice').post(`/api/v1/tasks/${first.id}/complete`).send({ outcome: 'approve' }).expect(409)).body.code).toBe('TASK_CLOSED');
    expect(await status(doc)).toBe('in_workflow');
    const mine = await tasksOf('maria');
    expect(mine.counts.mine).toBe(1);
    expect(mine.items[0]).toMatchObject({ title: 'Manager approval INV-4800', canComplete: true, canClaim: false, documentName: 'acme-4800' });
    expect((await tasksOf('alice', 'view=queue')).counts.queue).toBe(0);
    const done = await tasksOf('alice', 'view=mine&status=completed');
    expect(done.items.map((t) => t.id)).toEqual([first.id]);
  });

  it('maria rejects: a comment is required (422), then the document is back to Filed', async () => {
    const t = (await tasksOf('maria')).items[0]!;
    expect((await as('maria').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'reject' }).expect(422)).body.code).toBe('COMMENT_REQUIRED');
    expect((await as('maria').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'reject', comment: '  ' }).expect(422)).body.code).toBe('COMMENT_REQUIRED');
    expect(await status(doc)).toBe('in_workflow');
    await as('maria').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'reject', comment: 'total is wrong' }).expect(200);
    expect(await status(doc)).toBe('filed');
    const [run] = await instances(doc);
    expect(run).toMatchObject({ status: 'completed', result: 'rejected', canCancel: false });
    expect(run!.history.map((h) => [h.kind, h.outcome])).toEqual([
      ['started', null],
      ['task_created', null],
      ['task_claimed', null],
      ['task_released', null],
      ['task_completed', 'approve'],
      ['task_created', null],
      ['task_completed', 'reject'],
      ['completed', 'rejected'],
    ]);
    expect(run!.history[6]).toMatchObject({ comment: 'total is wrong', actor: { id: ids.maria } });
    expect((await tasksOf('maria')).items).toEqual([]);
  });

  it('the restart is a new instance with its own history; approving ends Active', async () => {
    await as('vic').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(403);
    await as('ivan').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(404);
    await as('alice').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'nope' }).expect(400);
    const start = await as('alice').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(201);
    expect(start.body).toMatchObject({ runNo: 2, status: 'running', startMode: 'manual', startedBy: { id: ids.alice }, currentStep: { key: 'review', name: 'Review' } });
    expect((await as('alice').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(409)).body.code).toBe('WORKFLOW_RUNNING');
    expect(await status(doc)).toBe('in_workflow');
    const t1 = (await tasksOf('bob', 'view=queue')).items[0]!;
    await as('bob').post(`/api/v1/tasks/${t1.id}/complete`).send({ outcome: 'approve' }).expect(200); // completing claims implicitly
    const t2 = (await tasksOf('maria')).items[0]!;
    await as('maria').post(`/api/v1/tasks/${t2.id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(await status(doc)).toBe('active');
    const runs = await instances(doc);
    expect(runs.map((r) => [r.runNo, r.status, r.result])).toEqual([[2, 'completed', 'approved'], [1, 'completed', 'rejected']]);
    expect(runs[0]!.history.map((h) => h.kind).filter((k) => k === 'started')).toHaveLength(1);
    expect(runs[1]!.history).toHaveLength(8);
  });

  it('a small invoice needs only the first step', async () => {
    const small = await file('small', { no: 'INV-100', amount: 100 });
    const t = (await tasksOf('alice', 'view=queue')).items.find((x) => x.title === 'Review invoice INV-100')!;
    await as('alice').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(await status(small)).toBe('active');
  });

  it('documents without the trigger template are not started (filed to active as before)', async () => {
    const plain = await file('plain');
    expect(await status(plain)).toBe('active');
    expect(await instances(plain)).toEqual([]);
  });

  it('manual start on an active document works, and cancel returns it to Filed', async () => {
    const d = await file('manual', undefined);
    const s = await as('alice').post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(201);
    expect(await status(d)).toBe('in_workflow');
    await as('vic').post(`/api/v1/workflows/${s.body.id}/cancel`).send({}).expect(403);
    await as('ivan').post(`/api/v1/workflows/${s.body.id}/cancel`).send({}).expect(404);
    const c = await as('alice').post(`/api/v1/workflows/${s.body.id}/cancel`).send({ reason: 'wrong flow' }).expect(200);
    expect(c.body).toMatchObject({ status: 'cancelled', result: null, canCancel: false });
    expect(c.body.tasks.map((t: T) => t.status)).toEqual(['cancelled']);
    expect(c.body.history.map((h: { kind: string }) => h.kind)).toEqual(['started', 'task_created', 'task_cancelled', 'cancelled']);
    expect(await status(d)).toBe('filed');
    await as('alice').post(`/api/v1/workflows/${s.body.id}/cancel`).send({}).expect(409);
  });

  it('a disabled definition neither auto-starts nor starts manually', async () => {
    const enabled = (await defs()).find((d) => d.enabled)!;
    await as('admin').post(`/api/v1/workflow-defs/${enabled.id}/disable`).expect(200);
    const d = await file('while-disabled', { no: 'INV-7', amount: 5000 });
    expect(await status(d)).toBe('active');
    expect((await as('alice').post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(422)).body.code).toBe('WORKFLOW_DEFINITION_DISABLED');
    await as('admin').post(`/api/v1/workflow-defs/${enabled.id}/enable`).expect(200);
  });

  it('an unresolvable assignee does not block filing: the document becomes active and the failure is audited', async () => {
    const enabled = (await defs()).find((d) => d.enabled)!;
    await as('admin').post(`/api/v1/workflow-defs/${enabled.id}/disable`).expect(200);
    const exprDef = invoiceDef({ key: 'expr-flow', trigger: { templateKey: 'invoice' } });
    exprDef.steps.review.assignee = { type: 'expression', expr: { var: 'invoice_no' } };
    await as('admin').post('/api/v1/workflow-defs').send({ definition: exprDef }).expect(201);
    const d = await file('bad-assignee', { no: 'INV-8', amount: 5 });
    expect(await status(d)).toBe('active');
    const a = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('details').where('action', '=', 'workflow.start_failed').where('document_id', '=', d).execute());
    expect(a).toHaveLength(1);
    const exprId = (await defs()).find((x) => x.key === 'expr-flow')!.id;
    await as('admin').post(`/api/v1/workflow-defs/${exprId}/disable`).expect(200);
    await as('admin').post(`/api/v1/workflow-defs/${enabled.id}/enable`).expect(200);
  });
});

// ---- parallel steps (T12.05) ----

describe('parallel approvals (T12.05)', () => {
  const parallelDef = (key: string, mode: 'any' | 'all') => ({
    key,
    name: `Sign (${mode})`,
    start: 'sign',
    steps: {
      sign: {
        type: 'parallel',
        mode,
        tasks: [
          { key: 'finance', title: 'Finance sign-off {doc.name}', assignee: { type: 'group', id: groups.finance } },
          { key: 'boss', title: 'Manager sign-off', assignee: { type: 'user', id: ids.maria } },
          { key: 'role', title: 'Admin sign-off', assignee: { type: 'role', id: adminRole } },
        ],
        approve: 'ok',
        reject: 'ko',
        rejectCommentRequired: true,
      },
      ok: { type: 'end', result: 'approved' },
      ko: { type: 'end', result: 'rejected' },
    },
  });
  const find = async (who: string, title: string, view = 'view=all') => (await tasksOf(who, view)).items.find((t) => t.title === title)!;

  it('all-of: every branch must approve; a rejection cancels the open siblings', async () => {
    await as('admin').post('/api/v1/workflow-defs').send({ definition: parallelDef('sign-all', 'all') }).expect(201);
    const d = await file('par-all');
    const s = await as('alice').post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'sign-all' }).expect(201);
    expect(s.body.tasks.map((t: T) => t.title).sort()).toEqual(['Admin sign-off', 'Finance sign-off par-all', 'Manager sign-off']);
    await as('maria').post(`/api/v1/tasks/${(await find('maria', 'Manager sign-off')).id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(await status(d)).toBe('in_workflow');
    const fin = await find('bob', 'Finance sign-off par-all');
    const detail = await as('bob').get(`/api/v1/tasks/${fin.id}`).expect(200);
    expect(detail.body.siblings).toHaveLength(2);
    await as('admin').post(`/api/v1/tasks/${(await find('admin', 'Admin sign-off')).id}/complete`).send({ outcome: 'approve' }).expect(200); // role holder
    await as('alice').post(`/api/v1/tasks/${fin.id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(await status(d)).toBe('active');

    const d2 = await file('par-all-2');
    await as('alice').post(`/api/v1/documents/${d2}/workflows`).send({ definitionKey: 'sign-all' }).expect(201);
    const boss = await find('maria', 'Manager sign-off', 'view=mine');
    expect((await as('maria').post(`/api/v1/tasks/${boss.id}/complete`).send({ outcome: 'reject' }).expect(422)).body.code).toBe('COMMENT_REQUIRED');
    await as('maria').post(`/api/v1/tasks/${boss.id}/complete`).send({ outcome: 'reject', comment: 'no' }).expect(200);
    expect(await status(d2)).toBe('filed');
    const [run] = await instances(d2);
    expect(run!.tasks.map((t) => t.status).sort()).toEqual(['cancelled', 'cancelled', 'completed']);
    expect((await tasksOf('alice', 'view=queue')).items.filter((t) => t.title.includes('par-all-2'))).toEqual([]);
  });

  it('any-of: the first approval cancels the siblings', async () => {
    await as('admin').post('/api/v1/workflow-defs').send({ definition: parallelDef('sign-any', 'any') }).expect(201);
    const d = await file('par-any');
    await as('alice').post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'sign-any' }).expect(201);
    const boss = await find('maria', 'Manager sign-off', 'view=mine');
    await as('maria').post(`/api/v1/tasks/${boss.id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(await status(d)).toBe('active');
    const [run] = await instances(d);
    expect(run!.tasks.map((t) => t.status).sort()).toEqual(['cancelled', 'cancelled', 'completed']);
  });

  it('a rejection loop (reject goes back to the first step) keeps one instance', async () => {
    const loop = invoiceDef({ key: 'loop-flow', trigger: undefined });
    loop.steps.manager.outcomes.reject.next = 'review';
    loop.steps.review.outcomes.approve.next = 'manager';
    await as('admin').post('/api/v1/workflow-defs').send({ definition: loop }).expect(201);
    const d = await file('loop-doc');
    await as('alice').post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'loop-flow' }).expect(201);
    const review = () => find('alice', 'Review invoice', 'view=queue');
    await as('alice').post(`/api/v1/tasks/${(await review()).id}/complete`).send({ outcome: 'approve' }).expect(200);
    const mgr = await find('maria', 'Manager approval', 'view=mine');
    await as('maria').post(`/api/v1/tasks/${mgr.id}/complete`).send({ outcome: 'reject', comment: 'redo' }).expect(200);
    expect(await status(d)).toBe('in_workflow');
    expect((await review()).id).toBeTruthy();
    const runs = await instances(d);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.tasks.map((t) => t.status)).toEqual(['completed', 'completed', 'open']);
  });
});

// ---- visibility, isolation, audit, outbox ----

describe('visibility, isolation, audit and events', () => {
  it('tasks are invisible to users who cannot read the document and to other workspaces', async () => {
    const d = await file('secret', { no: 'INV-20', amount: 10 });
    const t = (await tasksOf('alice', 'view=queue')).items.find((x) => x.title === 'Review invoice INV-20')!;
    await as('ivan').get(`/api/v1/tasks/${t.id}`).expect(404);
    await as('ivan').post(`/api/v1/tasks/${t.id}/claim`).expect(404);
    await as('ivan').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'approve' }).expect(404);
    await as('ivan').post(`/api/v1/tasks/${t.id}/comments`).send({ body: 'hi' }).expect(404);
    expect((await tasksOf('ivan', 'view=all')).items).toEqual([]);
    await as('ivan').get(`/api/v1/documents/${d}/workflows`).expect(404);
    // a viewer reads the task (READ on the folder) but cannot work it
    expect((await as('vic').get(`/api/v1/tasks/${t.id}`).expect(200)).body).toMatchObject({ canComplete: false, canClaim: false });
    expect((await tasksOf('vic', 'view=all')).items.map((x) => x.id)).toContain(t.id);
    expect((await tasksOf('vic')).items).toEqual([]);
    // another workspace
    await as('gina', globex).get(`/api/v1/tasks/${t.id}`).expect(404);
    await as('gina', globex).post(`/api/v1/tasks/${t.id}/claim`).expect(404);
    await as('gina', globex).post(`/api/v1/tasks/${t.id}/release`).expect(404);
    await as('gina', globex).post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'approve' }).expect(404);
    await as('gina', globex).post(`/api/v1/tasks/${t.id}/comments`).send({ body: 'x' }).expect(404);
    await as('gina', globex).get(`/api/v1/documents/${d}/workflows`).expect(404);
    await as('gina', globex).post(`/api/v1/documents/${d}/workflows`).send({ definitionKey: 'invoice-approval' }).expect(404);
    const inst = (await instances(d))[0]!;
    await as('gina', globex).post(`/api/v1/workflows/${inst.id}/cancel`).send({}).expect(404);
    expect((await as('gina', globex).get('/api/v1/tasks?view=all').expect(200)).body).toMatchObject({ items: [], counts: { mine: 0, queue: 0 } });
  });

  it('paginates the inbox (due first) with a stable cursor', async () => {
    for (let i = 0; i < 3; i += 1) await file(`page-${i}`, { no: `INV-3${i}`, amount: 10 });
    const p1 = await as('alice').get('/api/v1/tasks?view=queue&limit=2').expect(200);
    expect(p1.body.items).toHaveLength(2);
    expect(p1.body.nextCursor).toBeTruthy();
    const p2 = await as('alice').get(`/api/v1/tasks?view=queue&limit=2&cursor=${p1.body.nextCursor}`).expect(200);
    const all = await tasksOf('alice', 'view=queue&limit=200');
    const got = [...p1.body.items, ...p2.body.items].map((t: T) => t.id);
    expect(got).toEqual(all.items.slice(0, got.length).map((t) => t.id));
    expect(new Set(got).size).toBe(got.length);
    await as('alice').get('/api/v1/tasks?view=bogus').expect(400);
    expect((await tasksOf('alice', 'view=queue&workflow=nope')).items).toEqual([]);
  });

  it('audits definitions, starts, claims and completions; emits workflow.* and task.* events', async () => {
    const actions = (await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('outcome', '=', 'success').execute())).map((a) => a.action);
    for (const a of ['workflow_def.created', 'workflow_def.enabled', 'workflow_def.disabled', 'workflow.started', 'workflow.completed', 'workflow.cancelled', 'task.claimed', 'task.released', 'task.completed', 'task.commented']) expect(actions).toContain(a);
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['envelope']).execute());
    const types = new Set(events.map((e) => (e.envelope as { type: string }).type));
    for (const t of ['workflow.started', 'workflow.completed', 'workflow.cancelled', 'task.created', 'task.claimed', 'task.released', 'task.completed', 'task.cancelled', 'task.commented']) expect(types).toContain(t);
  });

  it('the realtime consumer routes task events by assignee and workflow events like document changes', async () => {
    const notifier = app.get(RealtimeNotifier);
    const rows = (await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(['envelope']).execute())).map((r) => r.envelope as { type: string; payload: Record<string, unknown> });
    const created = rows.find((e) => e.type === 'task.created' && e.payload.assigneeType === 'group')!;
    const started = rows.find((e) => e.type === 'workflow.started')!;
    const notices = await acme.withTenant(async (trx) => [await notifier.notice(trx, created as never), await notifier.notice(trx, started as never)]);
    expect(notices[0]).toMatchObject({ k: 'task', e: 'created', at: 'group', ai: groups.finance, st: 'open' });
    expect(notices[1]).toMatchObject({ k: 'document', e: 'workflow.started' });
  });

  it('the group queue query uses its partial index (EXPLAIN under forced RLS, with statistics)', async () => {
    await acme.withTenant(async (trx) => {
      const base = await trx.selectFrom('workflow_task').select(['instance_id', 'document_id']).limit(1).executeTakeFirstOrThrow();
      await sql`insert into workflow_task (tenant_id, id, instance_id, document_id, task_key, step_key, title, assignee_type, assignee_id, status, due_at)
                select ${acme.id}::uuid, gen_random_uuid(), ${base.instance_id}::uuid, ${base.document_id}::uuid, 'k' || g, 'review', 'bulk ' || g, 'group',
                       case when g % 50 = 0 then ${groups.finance!}::uuid else gen_random_uuid() end, case when g % 7 = 0 then 'open' else 'completed' end, now() + (g || ' minutes')::interval
                  from generate_series(1, 5000) g`.execute(trx);
    });
    const owner = Db.connect({ connectionString: db.url('dms_owner'), max: 1 });
    try {
      await owner.tx({ tenantId: acme.id }, (trx) => sql`analyze workflow_task`.execute(trx));
    } finally {
      await owner.destroy();
    }
    const plan = await acme.withTenant(async (trx) => {
      const r = await sql<{ 'QUERY PLAN': unknown }>`explain (format json)
        select t.id from workflow_task t
         where t.status = 'open' and t.claimed_by is null and t.assignee_type = 'group' and t.assignee_id = any(${sql.val([groups.finance!])}::uuid[])
         order by coalesce(t.due_at, 'infinity'::timestamptz), t.created_at, t.id limit 51`.execute(trx);
      return JSON.stringify(r.rows[0]!['QUERY PLAN']);
    });
    expect(plan).toContain('workflow_task_open_assignee_idx');
    expect(plan).not.toContain('Seq Scan');
  });
});
