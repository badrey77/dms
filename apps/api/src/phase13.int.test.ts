/**
 * Phase 13 CORE integration (SLAs T13.01, notifications T13.02, delegation, bulk and grants T13.03, connector hook T13.04), set up like
 * Phase 12's. Original header: Phase 12 CORE integration (Testcontainers Postgres + test issuer): workflow definitions (T12.02), the runtime with auto-start on
 * filing and manual start (T12.03), the tasks API with group queues, claims and comments (T12.04), parallel steps and restarts
 * after a rejection (T12.05), isolation, audit and outbox. The pure engine is covered by packages/domain/src/workflow.test.ts.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, toWireNames, type PresetName } from '@dms/domain/rights';
import { createServer, type Server } from 'node:net';
import { CORE_INGEST_PORT, NotificationMailer, RealtimeNotifier, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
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
let smtp: SmtpSink;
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
  ['lena', 'Lena AP-Lead', 'lena@acme.test', ['/aplead'], 'acme'],
  ['bob2', 'Bob Two', 'bob2@acme.test', ['/finance'], 'acme'],
  ['gina', 'Gina Globex', 'gina@globex.example', [], 'globex'],
] as const;

interface SmtpSink {
  port: number;
  server: Server;
  mails: { to: string; subject: string; body: string }[];
}

/** A minimal SMTP server that records mails (stands in for Mailpit). */
async function startSmtpSink(): Promise<SmtpSink> {
  const mails: SmtpSink['mails'] = [];
  const server = createServer((sock) => {
    let buf = '';
    let data = false;
    let to = '';
    sock.write('220 sink\r\n');
    sock.on('data', (c) => {
      buf += c.toString('utf8');
      for (;;) {
        if (data) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buf.slice(0, end);
          buf = buf.slice(end + 5);
          data = false;
          const subj = /^Subject: =\?UTF-8\?B\?([^?]+)\?=/m.exec(raw)?.[1];
          mails.push({ to, subject: subj ? Buffer.from(subj, 'base64').toString('utf8') : '', body: raw });
          sock.write('250 queued\r\n');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) sock.write('250 sink\r\n');
        else if (/^MAIL/i.test(line)) sock.write('250 ok\r\n');
        else if (/^RCPT/i.test(line)) {
          to = /<([^>]+)>/.exec(line)?.[1] ?? '';
          sock.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) {
          data = true;
          sock.write('354 go\r\n');
        } else if (/^QUIT/i.test(line)) sock.write('221 bye\r\n');
      }
    });
    sock.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as { port: number }).port, server, mails };
}

beforeAll(async () => {
  smtp = await startSmtpSink();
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
    DEV_CLOCK: '1',
    NOTIFY_SMTP_HOST: '127.0.0.1',
    NOTIFY_SMTP_PORT: String(smtp.port),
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
  smtp?.server.close();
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


// ---- helpers of Phase 13 ----

interface P13Task extends T {
  slaState: string;
  escalatedTo: { type: string; id: string } | null;
  escalationAction: string | null;
  assignee: { type: string; id: string };
  canDelegate: boolean;
  delegatedFrom: { id: string } | null;
}
interface Notif {
  id: string;
  eventType: string;
  title: string;
  link: string | null;
  read: boolean;
  taskId: string | null;
}
const taskOf = async (who: string, id: string) => (await as(who).get(`/api/v1/tasks/${id}`).expect(200)).body as P13Task;
const notifs = async (who: string, qs = '') =>
  (await as(who).get(`/api/v1/notifications?${qs}`).expect(200)).body as { items: Notif[]; unreadCount: number; nextCursor: string | null };
const clock = async (body: Record<string, unknown>) => (await as('admin').post('/api/v1/dev/clock').send(body).expect(200)).body as { evaluated: { reminded: number; overdue: number; escalated: number }; offsetMs: number };

const step = (title: string, assignee: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'task',
  name: 'Manager approval',
  title,
  assignee,
  outcomes: { approve: { next: 'approved' }, reject: { next: 'rejected', commentRequired: true } },
  ...extra,
});
const ends = { approved: { type: 'end', result: 'approved' }, rejected: { type: 'end', result: 'rejected' } };
const publish = async (definition: unknown) => as('admin').post('/api/v1/workflow-defs').send({ definition }).expect(201);
const startOn = async (doc: string, key: string, who = 'alice') => (await as(who).post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: key }).expect(201)).body as Run & { awaiting: { requestId: string; connector: string } | null };

let sla: { doc: string; task: string };

describe('SLA, escalation and the dev clock (T13.01)', () => {
  it('publishes a definition with an SLA; its escalation target must exist', async () => {
    const def = (to: string) => ({
      key: 'sla-flow',
      name: 'SLA flow',
      start: 'mgr',
      steps: {
        mgr: step('Manager approval {invoiceNo}', { type: 'user', id: ids.maria }, { dueIn: 'P2D', remindBefore: 'PT12H', escalation: { after: 'PT1H', action: 'escalate', to: { type: 'group', id: to } } }),
        ...ends,
      },
    });
    const bad = await as('admin').post('/api/v1/workflow-defs').send({ definition: def(newId()) }).expect(400);
    expect(bad.body.errors[0].path).toBe('steps.mgr.escalation.to.id');
    await publish(def(groups.aplead!));
    const noDue = await as('admin').post('/api/v1/workflow-defs/validate').send({ definition: { ...def(groups.aplead!), key: 'x', steps: { mgr: step('T', { type: 'user', id: ids.maria }, { escalation: { action: 'remind' } }), ...ends } } }).expect(200);
    expect(noDue.body).toMatchObject({ valid: false });
  });

  it('a task is on time, then due soon (reminder), overdue, and escalated, each exactly once', async () => {
    const doc = await file('inv-5100', { no: 'INV-5100', amount: 100 });
    const run = await startOn(doc, 'sla-flow');
    const t = (await tasksOf('maria')).items[0]!;
    sla = { doc, task: t.id };
    expect(run.tasks[0]!.id).toBe(t.id);
    let d = await taskOf('maria', t.id);
    expect(d).toMatchObject({ slaState: 'on_time', escalationAction: 'escalate', escalatedTo: null, canDelegate: true });
    const due = Date.parse(d.dueAt!);
    expect(due - Date.now()).toBeGreaterThan(47 * 3_600_000);

    expect((await clock({ offset: '+30h' })).evaluated).toEqual({ reminded: 0, overdue: 0, escalated: 0 });
    expect((await taskOf('maria', t.id)).slaState).toBe('on_time');
    expect((await clock({ offset: '+37h' })).evaluated).toEqual({ reminded: 1, overdue: 0, escalated: 0 });
    expect((await taskOf('maria', t.id)).slaState).toBe('due_soon');
    expect((await clock({ offset: '+37h' })).evaluated).toEqual({ reminded: 0, overdue: 0, escalated: 0 });

    expect((await clock({ offset: '+2910m' })).evaluated).toEqual({ reminded: 0, overdue: 1, escalated: 0 });
    d = await taskOf('maria', t.id);
    expect(d).toMatchObject({ slaState: 'overdue', overdue: true });
    expect((await tasksOf('maria')).counts.overdue).toBe(1);

    expect((await clock({ offset: '+49h' })).evaluated).toEqual({ reminded: 0, overdue: 0, escalated: 1 });
    d = await taskOf('maria', t.id);
    expect(d).toMatchObject({ slaState: 'escalated', canComplete: true, escalatedTo: { type: 'group', id: groups.aplead } });
    expect((await clock({ offset: '+4d' })).evaluated).toEqual({ reminded: 0, overdue: 0, escalated: 0 });

    const hist = (await instances(doc))[0]!.history.map((h) => h.kind);
    expect(hist).toEqual(['started', 'task_created', 'task_reminded', 'task_overdue', 'task_escalated']);
  });

  it('the AP lead group gets the escalated task and, through a workflow grant, the document', async () => {
    await as('lena').get(`/api/v1/documents/${sla.doc}`).expect(200);
    const q = await tasksOf('lena', 'view=queue');
    expect(q.items.map((x) => x.id)).toContain(sla.task);
    expect(q.counts.queue).toBeGreaterThanOrEqual(1);
    const lt = await taskOf('lena', sla.task);
    expect(lt).toMatchObject({ canComplete: true, slaState: 'escalated' });
    // a member of nothing still cannot see it
    await as('ivan').get(`/api/v1/tasks/${sla.task}`).expect(404);
    await as('ivan').get(`/api/v1/documents/${sla.doc}`).expect(404);
    // the grant is revoked when the task closes
    const grants = () => acme.withTenant((trx) => trx.selectFrom('acl_grant').select(['principal_type', 'revoked_at']).where('source_id', '=', sla.task).execute());
    expect((await grants()).filter((g) => g.revoked_at === null).length).toBeGreaterThan(0);
  });

  it('emits task.reminded, task.overdue and task.escalated and audits them', async () => {
    const types = new Set((await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('envelope').execute())).map((e) => (e.envelope as { type: string }).type));
    for (const t of ['task.reminded', 'task.overdue', 'task.escalated', 'notification.created']) expect(types).toContain(t);
    const actions = (await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').execute())).map((a) => a.action);
    for (const a of ['task.reminded', 'task.overdue', 'task.escalated']) expect(actions).toContain(a);
  });

  it('reassign hands the task over and removes it from the previous assignee', async () => {
    await clock({ reset: true });
    await publish({
      key: 'sla-reassign',
      name: 'SLA reassign',
      start: 'mgr',
      steps: { mgr: step('Reassign me {invoiceNo}', { type: 'user', id: ids.maria }, { dueIn: 'PT4H', escalation: { action: 'reassign', to: { type: 'user', id: ids.bob2 } } }), ...ends },
    });
    const doc = await file('inv-5200', { no: 'INV-5200', amount: 1 });
    await startOn(doc, 'sla-reassign');
    const t = (await tasksOf('maria')).items.find((x) => x.title.includes('INV-5200'))!;
    expect((await clock({ offset: '+5h' })).evaluated).toMatchObject({ overdue: 1, escalated: 1 });
    expect((await tasksOf('maria')).items.map((x) => x.id)).not.toContain(t.id);
    expect((await tasksOf('bob2')).items.map((x) => x.id)).toContain(t.id);
    expect(await taskOf('bob2', t.id)).toMatchObject({ assignee: { type: 'user', id: ids.bob2 }, slaState: 'escalated', canComplete: true });
    await clock({ reset: true });
  });

  it('only a signed-in user may set the clock, and bad offsets are rejected', async () => {
    await as('maria').post('/api/v1/dev/clock').send({ offset: 'tomorrow' }).expect(400);
    await as('maria').post('/api/v1/dev/clock').send({}).expect(400);
    await http().post('/api/v1/dev/clock').set('Host', `${acme.domain}:8080`).send({ reset: true }).expect(401);
    expect((await clock({ reset: true })).offsetMs).toBe(0);
  });
});

describe('notifications (T13.02)', () => {
  it('lists my notifications with deep links, the unread count and filters', async () => {
    const m = await notifs('maria');
    expect(m.items.map((n) => n.eventType).sort()).toEqual(expect.arrayContaining(['task.assigned', 'task.reminder', 'task.escalated']));
    expect(m.unreadCount).toBe(m.items.filter((n) => !n.read).length);
    const esc = m.items.find((n) => n.eventType === 'task.escalated' && n.taskId === sla.task)!;
    expect(esc.title).toBe('Task escalated: Manager approval INV-5100');
    expect(esc.link).toBe(`/tasks/${sla.task}`);
    const l = await notifs('lena');
    expect(l.items.map((n) => n.eventType)).toContain('task.escalated');
    expect((await notifs('maria', 'unread=true&limit=1')).items).toHaveLength(1);
    expect((await notifs('maria', 'unread=true&limit=1')).nextCursor).toBeTruthy();
    expect((await notifs('ivan')).items).toEqual([]);
    await as('maria').get('/api/v1/notifications?limit=0').expect(400);
  });

  it('marks one read, then all read; nobody else can read mine', async () => {
    const before = await notifs('maria');
    const one = before.items[0]!;
    await as('lena').post(`/api/v1/notifications/${one.id}/read`).expect(404);
    expect((await as('maria').post(`/api/v1/notifications/${one.id}/read`).expect(200)).body).toMatchObject({ id: one.id, read: true });
    expect((await notifs('maria')).unreadCount).toBe(before.unreadCount - 1);
    const all = await as('maria').post('/api/v1/notifications/read-all').expect(200);
    expect(all.body).toMatchObject({ unreadCount: 0 });
    expect((await notifs('maria', 'unread=true')).items).toEqual([]);
    expect((await notifs('lena')).unreadCount).toBeGreaterThan(0);
  });

  it('per-user email settings per event type (default on)', async () => {
    const s = await as('lena').get('/api/v1/me/notification-settings').expect(200);
    expect(s.body.items.map((i: { eventType: string }) => i.eventType)).toEqual(['task.assigned', 'task.reminder', 'task.escalated', 'task.delegated', 'workflow.completed', 'workflow.rejected']);
    expect(s.body.items.every((i: { email: boolean }) => i.email)).toBe(true);
    const put = await as('lena').put('/api/v1/me/notification-settings').send({ items: [{ eventType: 'task.delegated', email: false }] }).expect(200);
    expect(put.body.items.find((i: { eventType: string }) => i.eventType === 'task.delegated').email).toBe(false);
    expect((await as('maria').get('/api/v1/me/notification-settings').expect(200)).body.items.find((i: { eventType: string }) => i.eventType === 'task.delegated').email).toBe(true);
    await as('lena').put('/api/v1/me/notification-settings').send({ items: [{ eventType: 'nope', email: false }] }).expect(400);
  });

  it('the email channel sends "Task escalated: ..." with a link to the task, once, and honours the setting', async () => {
    const mailer = app.get(NotificationMailer);
    const rows = await acme.withTenant((trx) =>
      trx.selectFrom('notification').innerJoin('user', (j) => j.onRef('user.id', '=', 'notification.user_id').onRef('user.tenant_id', '=', 'notification.tenant_id')).select(['notification.id as id', 'notification.title as title', 'user.email as email', 'notification.email_status as st', 'notification.event_type as et']).where('notification.event_type', '=', 'task.escalated').execute(),
    );
    const lena = rows.find((r) => r.email === 'lena@acme.test')!;
    expect(lena.st).toBe('pending');
    expect(await acme.withTenant((trx) => mailer.deliver(trx, lena.id, acme.id))).toBe('sent');
    expect(await acme.withTenant((trx) => mailer.deliver(trx, lena.id, acme.id))).toBe('skipped');
    const mail = smtp.mails.find((m) => m.to === 'lena@acme.test')!;
    expect(mail.subject).toBe('Task escalated: Manager approval INV-5100');
    expect(mail.body).toContain(`/tasks/${sla.task}`);
    expect(smtp.mails.filter((m) => m.to === 'lena@acme.test')).toHaveLength(1);
    // lena switched task.delegated mail off: the row is in-app only
    const doc = await file('inv-5300', { no: 'INV-5300', amount: 1 });
    await startOn(doc, 'sla-flow');
    const t = (await tasksOf('maria')).items.find((x) => x.title.includes('INV-5300'))!;
    await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.lena }).expect(200);
    const del = (await acme.withTenant((trx) => trx.selectFrom('notification').select(['email_status', 'title']).where('user_id', '=', ids.lena!).where('event_type', '=', 'task.delegated').execute()))[0]!;
    expect(del).toMatchObject({ email_status: 'none', title: 'Task delegated to you: Manager approval INV-5300' });
  });

  it('notification.created reaches the realtime stream of its user; task events name the previous assignee', async () => {
    const notifier = app.get(RealtimeNotifier);
    const rows = (await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('envelope').execute())).map((r) => r.envelope as { type: string; payload: Record<string, unknown> });
    const created = rows.find((e) => e.type === 'notification.created' && e.payload.userId === ids.lena)!;
    const delegated = rows.find((e) => e.type === 'task.delegated')!;
    const notices = await acme.withTenant(async (trx) => [await notifier.notice(trx, created as never), await notifier.notice(trx, delegated as never)]);
    expect(notices[0]).toMatchObject({ k: 'notification', u: ids.lena });
    expect(notices[1]).toMatchObject({ k: 'task', e: 'delegated', at: 'user', ai: ids.lena, pt: 'user', pi: ids.maria });
  });
});

describe('delegation, bulk completion and workflow grants (T13.03)', () => {
  let doc = '';
  let task = '';

  it('delegating gives the assignee a read grant and moves the task between inboxes', async () => {
    await publish({ key: 'plain', name: 'Plain', start: 'mgr', steps: { mgr: step('Plain approval {invoiceNo}', { type: 'user', id: ids.maria }), ...ends } });
    doc = await file('inv-5400', { no: 'INV-5400', amount: 10 });
    await startOn(doc, 'plain');
    task = (await tasksOf('maria')).items.find((x) => x.title.includes('INV-5400'))!.id;
    await as('ivan').get(`/api/v1/documents/${doc}`).expect(404);

    const r = await as('maria').post(`/api/v1/tasks/${task}/delegate`).send({ toUserId: ids.ivan, comment: 'please check' }).expect(200);
    expect(r.body).toMatchObject({ assignee: { type: 'user', id: ids.ivan }, delegatedFrom: { id: ids.maria }, canComplete: false });
    expect((await tasksOf('maria')).items.map((x) => x.id)).not.toContain(task);
    expect((await tasksOf('ivan')).items.map((x) => x.id)).toContain(task);
    const opened = await as('ivan').get(`/api/v1/documents/${doc}`).expect(200);
    expect(opened.body.rights).toEqual(expect.arrayContaining(['readMeta', 'readContent']));
    expect(opened.body.rights).not.toContain('editMeta');
    await as('ivan').get(`/api/v1/documents/${doc}/workflows`).expect(200);
    expect(await taskOf('ivan', task)).toMatchObject({ canComplete: true, canDelegate: true });
    expect((await notifs('ivan')).items.map((n) => n.eventType)).toContain('task.delegated');
    // maria no longer works it
    await as('maria').post(`/api/v1/tasks/${task}/complete`).send({ outcome: 'approve' }).expect(403);
    const hist = (await instances(doc))[0]!.history.map((h) => h.kind);
    expect(hist).toContain('task_delegated');
  });

  it('the grant ends with the task: completing revokes it', async () => {
    const done = await as('ivan').post(`/api/v1/tasks/${task}/complete`).send({ outcome: 'approve' }).expect(200);
    expect(done.body.status).toBe('completed');
    await as('ivan').get(`/api/v1/documents/${doc}`).expect(404);
    const g = await acme.withTenant((trx) => trx.selectFrom('acl_grant').select('revoked_at').where('source_id', '=', task).execute());
    expect(g.length).toBeGreaterThan(0);
    expect(g.every((x) => x.revoked_at !== null)).toBe(true);
    // the starter hears about the end
    expect((await notifs('alice')).items.map((n) => n.eventType)).toContain('workflow.completed');
  });

  it('cancelling the workflow also revokes the grants', async () => {
    const d = await file('inv-5500', { no: 'INV-5500', amount: 10 });
    const run = await startOn(d, 'plain');
    const t = (await tasksOf('maria')).items.find((x) => x.title.includes('INV-5500'))!;
    await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.ivan }).expect(200);
    await as('ivan').get(`/api/v1/documents/${d}`).expect(200);
    await as('alice').post(`/api/v1/workflows/${run.id}/cancel`).send({}).expect(200);
    await as('ivan').get(`/api/v1/documents/${d}`).expect(404);
  });

  it('delegation rules: assignee or admin, an active other user, optional If-Match', async () => {
    const d = await file('inv-5600', { no: 'INV-5600', amount: 10 });
    await startOn(d, 'plain');
    const t = (await tasksOf('maria')).items.find((x) => x.title.includes('INV-5600'))!;
    await as('vic').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.bob }).expect(403);
    await as('ivan').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.bob }).expect(404);
    await as('gina', globex).post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.bob }).expect(404);
    expect((await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: newId() }).expect(400)).body.code).toBe('VALIDATION_FAILED');
    expect((await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.maria }).expect(422)).body.code).toBe('DELEGATE_NOT_ELIGIBLE');
    await acme.withTenant((trx) => trx.updateTable('user').set({ status: 'disabled' }).where('id', '=', ids.vic!).execute());
    expect((await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.vic }).expect(422)).body.code).toBe('DELEGATE_NOT_ELIGIBLE');
    await acme.withTenant((trx) => trx.updateTable('user').set({ status: 'active' }).where('id', '=', ids.vic!).execute());
    await as('maria').post(`/api/v1/tasks/${t.id}/delegate`).set('If-Match', 'W/"999"').send({ toUserId: ids.bob }).expect(412);
    // an admin can delegate a task he does not hold
    await as('admin').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.bob }).expect(200);
    expect((await tasksOf('bob')).items.map((x) => x.id)).toContain(t.id);
    // a closed task cannot be delegated
    await as('bob').post(`/api/v1/tasks/${t.id}/complete`).send({ outcome: 'approve' }).expect(200);
    expect((await as('admin').post(`/api/v1/tasks/${t.id}/delegate`).send({ toUserId: ids.maria }).expect(409)).body.code).toBe('TASK_CLOSED');
  });

  it('bulk-complete answers 200 with a result per task (partial failure allowed)', async () => {
    const mk = async (n: string) => {
      const d = await file(`inv-${n}`, { no: `INV-${n}`, amount: 10 });
      await startOn(d, 'plain');
      return (await tasksOf('maria', 'limit=200')).items.find((x) => x.title.includes(`INV-${n}`))!.id;
    };
    const [a, b, c] = [await mk('6001'), await mk('6002'), await mk('6003')];
    const missing = newId();
    const r = await as('maria').post('/api/v1/tasks/bulk-complete').send({ taskIds: [a, b, missing, a], outcome: 'approve', comment: 'ok' }).expect(200);
    expect(r.body.results.map((x: { status: string; code: string | null }) => [x.status, x.code])).toEqual([['completed', null], ['completed', null], ['failed', 'NOT_FOUND'], ['failed', 'VALIDATION_FAILED']]);
    expect(r.body).toMatchObject({ completed: 2, failed: 2 });
    expect((await taskOf('maria', a)).status).toBe('completed');
    const again = await as('maria').post('/api/v1/tasks/bulk-complete').send({ taskIds: [a], outcome: 'approve' }).expect(200);
    expect(again.body.results[0]).toMatchObject({ status: 'failed', code: 'TASK_CLOSED' });
    const noComment = await as('maria').post('/api/v1/tasks/bulk-complete').send({ taskIds: [c], outcome: 'reject' }).expect(200);
    expect(noComment.body.results[0]).toMatchObject({ status: 'failed', code: 'COMMENT_REQUIRED' });
    expect((await taskOf('maria', c)).status).toBe('open');
    const notMine = await as('bob').post('/api/v1/tasks/bulk-complete').send({ taskIds: [c], outcome: 'approve' }).expect(200);
    expect(notMine.body.results[0]).toMatchObject({ status: 'failed', code: 'TASK_NOT_ELIGIBLE' });
    const other = await as('gina', globex).post('/api/v1/tasks/bulk-complete').send({ taskIds: [c], outcome: 'approve' }).expect(200);
    expect(other.body.results[0]).toMatchObject({ status: 'failed', code: 'NOT_FOUND' });
    await as('maria').post('/api/v1/tasks/bulk-complete').send({ taskIds: [], outcome: 'approve' }).expect(400);
    const audited = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('action', '=', 'task.bulk_completed').execute());
    expect(audited.length).toBeGreaterThan(0);
  });
});

describe('connector hook (T13.04)', () => {
  const ext = (onError: boolean) => ({
    key: onError ? 'esign' : 'esign-noerr',
    name: 'E-signature',
    start: 'sign',
    steps: { sign: { type: 'external', name: 'E-signature', connector: 'esign', request: { template: 'nda' }, next: 'approved', ...(onError ? { onError: 'rejected' } : {}) }, approved: ends.approved, ...(onError ? { rejected: ends.rejected } : {}) },
  });

  it('waits in awaiting_external, emits workflow.connector_requested and resumes on the reply', async () => {
    await publish(ext(true));
    const doc = await file('contract', { no: 'C-1', amount: 1 });
    const run = await startOn(doc, 'esign');
    expect(run).toMatchObject({ status: 'awaiting_external', canCancel: true, awaiting: { connector: 'esign' } });
    expect(await status(doc)).toBe('in_workflow');
    const events = (await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('envelope').execute())).map((r) => r.envelope as { type: string; payload: Record<string, unknown> });
    const req = events.find((e) => e.type === 'workflow.connector_requested' && e.payload.instanceId === run.id)!;
    expect(req.payload).toMatchObject({ connector: 'esign', requestId: run.awaiting!.requestId, request: { template: 'nda' } });
    // a second start is refused while waiting
    await as('alice').post(`/api/v1/documents/${doc}/workflows`).send({ definitionKey: 'esign' }).expect(409);

    const body = { result: 'ok', data: { signedBy: 'Jane' } };
    await as('vic').post(`/api/v1/workflows/${run.id}/external-reply`).send(body).expect(403);
    await as('ivan').post(`/api/v1/workflows/${run.id}/external-reply`).send(body).expect(404);
    expect((await as('alice').post(`/api/v1/workflows/${run.id}/external-reply`).send({ ...body, requestId: newId() }).expect(409)).body.code).toBe('WORKFLOW_NOT_AWAITING');
    const done = await as('alice').post(`/api/v1/workflows/${run.id}/external-reply`).send({ ...body, requestId: run.awaiting!.requestId }).expect(200);
    expect(done.body).toMatchObject({ status: 'completed', result: 'approved', awaiting: null });
    expect(done.body.history.map((h: { kind: string }) => h.kind)).toEqual(['started', 'external_requested', 'external_replied', 'completed']);
    expect(await status(doc)).toBe('active');
    expect((await as('alice').post(`/api/v1/workflows/${run.id}/external-reply`).send(body).expect(409)).body.code).toBe('WORKFLOW_NOT_AWAITING');
    const after = (await acme.withTenant((trx) => trx.selectFrom('outbox_event').select('envelope').execute())).map((r) => r.envelope as { type: string; payload: Record<string, unknown> });
    expect(after.some((e) => e.type === 'workflow.connector_replied' && e.payload.result === 'ok')).toBe(true);
  });

  it('an error reply follows onError, is refused without one, and a waiting run can be cancelled', async () => {
    const doc = await file('contract-2', { no: 'C-2', amount: 1 });
    const run = await startOn(doc, 'esign');
    const rej = await as('alice').post(`/api/v1/workflows/${run.id}/external-reply`).send({ result: 'error' }).expect(200);
    expect(rej.body).toMatchObject({ status: 'completed', result: 'rejected' });
    await publish(ext(false));
    const doc2 = await file('contract-3', { no: 'C-3', amount: 1 });
    const run2 = await startOn(doc2, 'esign-noerr');
    expect((await as('alice').post(`/api/v1/workflows/${run2.id}/external-reply`).send({ result: 'error' }).expect(400)).body.code).toBe('VALIDATION_FAILED');
    const c = await as('alice').post(`/api/v1/workflows/${run2.id}/cancel`).send({}).expect(200);
    expect(c.body).toMatchObject({ status: 'cancelled', awaiting: null });
    expect(await status(doc2)).toBe('filed');
    await as('gina', globex).post(`/api/v1/workflows/${run2.id}/external-reply`).send({ result: 'ok' }).expect(404);
  });
});
