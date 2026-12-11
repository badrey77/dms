/**
 * Phase 2 CORE integration (Testcontainers Postgres + test issuer): IAM schema and root ACL (T2.01), group sync
 * (T2.02), authorization v1 + overlays + break-glass + generated matrix (T2.03), ACL API (T2.04), identity admin
 * (T2.05), move / trash / restore incl. a 10k-folder move (T2.06), audit sealer + verify + tamper (T2.07),
 * security regressions (T2.08).
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@dms/config';
import { newId } from '@dms/contracts';
import { PRESETS, RIGHT_WIRE_NAMES, Rights, toWireNames, type PresetName } from '@dms/domain/rights';
import { SYSTEM_ROLES } from '@dms/domain/iam';
import { AuditSealService, CORE_INGEST_PORT, GroupSyncService, type CoreIngestPort, type IngestSubmissionPort } from '@dms/core';
import { Db, sql } from '@dms/db';
import { createLogger } from '@dms/observability';
import { TestIssuer, createTestDatabase, createTestTenant, stopTestDatabases, type TestDatabase, type TestTenant } from '@dms/testing';
import { createApp } from './bootstrap.js';

const SECRETS_KEY = 'integration-test-secrets-key-0123456789abcdef';
const SHA1 = '1'.repeat(64);
const fakeIngest: IngestSubmissionPort = { submitCheckin: async () => ({ ingestJobId: newId() }) };

let db: TestDatabase;
let issuer: TestIssuer;
let app: INestApplication;
let acme: TestTenant;
let globex: TestTenant;
let port: CoreIngestPort;
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

const http = () => request(app.getHttpServer());
const host = (t: TestTenant) => `${t.domain}:8080`;
const as = (who: string, t: TestTenant = acme) => {
  const auth = (r: request.Test) => r.set('Host', host(t)).set('Authorization', `Bearer ${tokens[who]}`);
  return {
    get: (url: string) => auth(http().get(url)),
    post: (url: string) => auth(http().post(url)),
    put: (url: string) => auth(http().put(url)),
    patch: (url: string) => auth(http().patch(url)),
    delete: (url: string) => auth(http().delete(url)),
  };
};

const USERS = [
  ['admin', 'Ada Admin', 'admin@acme.test', [] as string[], 'acme'],
  ['alice', 'Alice Martin', 'alice@acme.test', ['/finance', '/hr'], 'acme'],
  ['bob', 'Bob Brown', 'bob@acme.test', ['/hr'], 'acme'],
  ['ivan', 'Ivan Nobody', 'ivan@acme.test', [], 'acme'],
  ['audrey', 'Audrey Auditor', 'audrey@acme.test', [], 'acme'],
  ['matrix', 'Matt Rix', 'matrix@acme.test', [], 'acme'],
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
      .values({
        tenant_id: acme.id,
        sha256: SHA1,
        volume_id: '00000000-0000-7000-8000-00000000f002',
        storage_key: `tenants/${acme.id}/sha256/11/11/${SHA1}`,
        size_bytes: 1234,
        mime: 'application/pdf',
        scan_status: 'clean',
      })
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
  await acme.assignRole(ids.audrey!, 'auditor');
}, 180_000);

afterAll(async () => {
  await app?.close();
  await issuer?.stop();
  await db?.drop();
  await stopTestDatabases();
});

async function ingest(folderId: string, name: string, by = 'admin', t: TestTenant = acme): Promise<string> {
  const jobId = newId();
  const reg = await t.withTenant((trx) =>
    port.registerFromIngest(trx, {
      ingestJobId: jobId,
      submittedBy: ids[by]!,
      target: { kind: 'folder', folderId, name },
      original: { blobSha256: SHA1, mime: 'application/pdf', sizeBytes: 1234, originalFilename: name, pageCount: null },
      profile: 'minimal',
    }),
  );
  await t.withTenant((trx) => port.requestTransition(trx, { ingestJobId: jobId, documentId: reg.documentId, to: 'processing', stage: 'normalize' }));
  await t.withTenant((trx) => port.fileFromIngest(trx, { ingestJobId: jobId, documentId: reg.documentId }));
  return reg.documentId;
}

async function folder(parentId: string, name: string, who = 'admin'): Promise<string> {
  return (await as(who).post('/api/v1/folders').send({ parentId, name }).expect(201)).body.id;
}

async function aclEtag(kind: 'folders' | 'documents', id: string, who = 'admin'): Promise<string> {
  return (await as(who).get(`/api/v1/${kind}/${id}/acl`).expect(200)).headers.etag as string;
}

async function groupId(name: string): Promise<string> {
  return acme.withTenant(async (trx) => (await trx.selectFrom('group').select('id').where('name', '=', name).executeTakeFirstOrThrow()).id);
}

async function roleId(key: string, t: TestTenant = acme): Promise<string> {
  return t.withTenant(async (trx) => (await trx.selectFrom('role').select('id').where('key', '=', key).executeTakeFirstOrThrow()).id);
}

const rightsOf = (p: PresetName) => toWireNames(PRESETS[p]);

describe('IAM schema and root ACL (T2.01)', () => {
  it('seeds the system roles exactly as the domain catalogue (SQL = SYSTEM_ROLES)', async () => {
    const roles = await acme.withTenant((trx) => trx.selectFrom('role').select(['key', 'permissions', 'system']).orderBy('key').execute());
    expect(roles.map((r) => r.key).sort()).toEqual(SYSTEM_ROLES.map((r) => r.key).sort());
    for (const r of roles) {
      expect(r.system).toBe(true);
      expect([...r.permissions].sort()).toEqual([...SYSTEM_ROLES.find((s) => s.key === r.key)!.permissions].sort());
    }
  });

  it('root ACL is "everyone: Viewer, admin: Owner"; the tenant admin e-mail becomes admin at first login', async () => {
    const acl = await as('admin').get(`/api/v1/folders/${acme.rootFolderId}/acl`).expect(200);
    expect(acl.body).toMatchObject({ inherited: false, inheritedFrom: null, aclName: null });
    expect(acl.body.entries.map((e: { principal: { type: string; displayName: string }; preset: string }) => [e.principal.type, e.principal.displayName, e.preset])).toEqual([
      ['everyone', 'All users', 'viewer'],
      ['role', 'Administrator', 'owner'],
    ]);
    const me = await as('admin').get('/api/v1/me').expect(200);
    expect(me.body.roles.map((r: { key: string }) => r.key)).toEqual(['admin']);
    expect(me.body.permissions).toEqual(expect.arrayContaining(['admin.users', 'admin.roles', 'admin.acls', 'audit.read', 'acl.break_glass']));
    const gina = await as('gina', globex).get('/api/v1/me').expect(200);
    expect(gina.body.roles.map((r: { key: string }) => r.key)).toEqual(['admin']);
    const ivan = await as('ivan').get('/api/v1/me').expect(200);
    expect(ivan.body).toMatchObject({ roles: [], permissions: [], groups: [] });
  });

  it('a user without grants reads the root but cannot create in it', async () => {
    const r = await as('ivan').get(`/api/v1/folders/${acme.rootFolderId}`).expect(200);
    expect(r.body.rights).toEqual(['readMeta', 'readContent']);
    expect((await as('ivan').post('/api/v1/folders').send({ parentId: acme.rootFolderId, name: 'Nope' }).expect(403)).body.code).toBe('ACL_DENIED');
    await folder(acme.rootFolderId, 'Admin made this');
  });
});

describe('group sync from the groups claim (T2.02)', () => {
  it('creates idp groups, sets memberships, audits and emits membership.changed', async () => {
    const me = await as('alice').get('/api/v1/me').expect(200);
    expect(me.body.groups.map((g: { name: string }) => g.name)).toEqual(['finance', 'hr']);
    const groups = await acme.withTenant((trx) => trx.selectFrom('group').select(['name', 'source', 'external_id']).orderBy('name').execute());
    expect(groups).toEqual([
      { name: 'finance', source: 'idp', external_id: 'finance' },
      { name: 'hr', source: 'idp', external_id: 'hr' },
    ]);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action', 'details']).where('resource_id', '=', ids.alice!).where('action', '=', 'user.groups_synced').execute());
    expect(audit).toHaveLength(1);
    const events = await acme.withTenant((trx) =>
      trx.selectFrom('outbox_event').select('envelope').where(sql<boolean>`envelope->>'type' = 'membership.changed'`).where(sql<boolean>`envelope->'payload'->>'userId' = ${ids.alice!}`).execute(),
    );
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('a later claim without a group removes the membership (local groups untouched)', async () => {
    const sync = app.get(GroupSyncService);
    const changed = await acme.withTenant((trx) => sync.syncFromClaims(trx, acme.id, ids.bob!, []));
    expect(changed).toBe(true);
    expect((await as('bob').get('/api/v1/me').expect(200)).body.groups).toEqual([]);
    const again = await acme.withTenant((trx) => sync.syncFromClaims(trx, acme.id, ids.bob!, ['/hr']));
    expect(again).toBe(true);
    expect((await as('bob').get('/api/v1/me').expect(200)).body.groups.map((g: { name: string }) => g.name)).toEqual(['hr']);
  });
});

describe('ACL API (T2.04)', () => {
  let finance: string;
  let invoices: string;
  let doc: string;

  beforeAll(async () => {
    finance = await folder(acme.rootFolderId, 'Finance');
    invoices = await folder(finance, 'Invoices 2026');
    doc = await ingest(invoices, 'invoice-acme.pdf');
  });

  it('a new folder inherits; breaking it with entries re-points the inheriting subtree (folders and documents)', async () => {
    const before = await as('admin').get(`/api/v1/folders/${invoices}/acl`).expect(200);
    expect(before.body).toMatchObject({ inherited: true, inheritedFrom: { id: acme.rootFolderId } });
    const fin = await groupId('finance');
    const admin = await roleId('admin');
    await as('admin').put(`/api/v1/folders/${finance}/acl`).send({ inherit: false, entries: [] }).expect(428);
    const etag = await aclEtag('folders', finance);
    const put = await as('admin')
      .put(`/api/v1/folders/${finance}/acl`)
      .set('If-Match', etag)
      .send({
        inherit: false,
        entries: [
          { principalType: 'group', principalId: fin, rights: rightsOf('owner') },
          { principalType: 'role', principalId: admin, rights: rightsOf('owner') },
        ],
      })
      .expect(200);
    expect(put.body).toMatchObject({ inherited: false, inheritedFrom: null });
    expect(put.headers.etag).not.toBe(etag);
    await as('admin').put(`/api/v1/folders/${finance}/acl`).set('If-Match', etag).send({ inherit: true }).expect(412);
    const sub = await as('admin').get(`/api/v1/folders/${invoices}/acl`).expect(200);
    expect(sub.body).toMatchObject({ inherited: true, aclId: put.body.aclId, inheritedFrom: { id: finance, name: 'Finance' } });
    const d = await as('admin').get(`/api/v1/documents/${doc}/acl`).expect(200);
    expect(d.body.aclId).toBe(put.body.aclId);
    // alice (finance) can work there; bob (hr) and ivan see nothing, not even existence.
    await folder(invoices, 'Q1', 'alice');
    await as('alice').get(`/api/v1/documents/${doc}`).expect(200);
    await as('bob').get(`/api/v1/folders/${finance}`).expect(404);
    await as('ivan').get(`/api/v1/documents/${doc}`).expect(404);
    const rootChildren = await as('bob').get(`/api/v1/folders/${acme.rootFolderId}/children`).expect(200);
    expect(rootChildren.body.items.map((i: { name: string }) => i.name)).not.toContain('Finance');
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select(['action', 'actor_id']).where('action', '=', 'acl.changed').where('resource_id', '=', finance).execute());
    expect(audit).toEqual([{ action: 'acl.changed', actor_id: ids.admin }]);
    const events = await acme.withTenant((trx) => trx.selectFrom('outbox_event').select(sql<string>`envelope->>'type'`.as('type')).where(sql<boolean>`envelope->'payload'->>'resourceId' = ${finance}`).execute());
    expect(events.map((e) => e.type)).toContain('acl.reassigned');
  });

  it('lock-out guard, unknown principals and validation are 400', async () => {
    const etag = await aclEtag('folders', finance);
    const r = await as('admin')
      .put(`/api/v1/folders/${finance}/acl`)
      .set('If-Match', etag)
      .send({ inherit: false, entries: [{ principalType: 'everyone', principalId: null, rights: rightsOf('reader') }] })
      .expect(400);
    expect(r.body.code).toBe('VALIDATION_FAILED');
    await as('admin')
      .put(`/api/v1/folders/${finance}/acl`)
      .set('If-Match', etag)
      .send({ inherit: false, entries: [{ principalType: 'user', principalId: newId(), rights: rightsOf('owner') }] })
      .expect(400);
    await as('admin').put(`/api/v1/folders/${finance}/acl`).set('If-Match', etag).send({ inherit: true, aclId: newId() }).expect(400);
    // Without MANAGE_ACL: alice is Owner on Finance, but ivan is not → 404 (no READ_META)
    await as('ivan').put(`/api/v1/folders/${finance}/acl`).set('If-Match', etag).send({ inherit: true }).expect(404);
    // bob reads the root but cannot manage it → 403
    const root = await aclEtag('folders', acme.rootFolderId);
    expect((await as('bob').put(`/api/v1/folders/${acme.rootFolderId}/acl`).set('If-Match', root).send({ inherit: true }).expect(403)).body.code).toBe('ACL_DENIED');
    expect((await as('admin').put(`/api/v1/folders/${acme.rootFolderId}/acl`).set('If-Match', root).send({ inherit: true }).expect(409)).body.code).toBe('CONFLICT');
  });

  it('effective rights: mine, and (MANAGE_ACL) another principal’s', async () => {
    const mine = await as('alice').get(`/api/v1/folders/${finance}/effective-rights`).expect(200);
    expect(mine.body.rights).toEqual([...RIGHT_WIRE_NAMES]);
    const bob = await as('admin').get(`/api/v1/documents/${doc}/effective-rights?principalType=user&principalId=${ids.bob}`).expect(200);
    expect(bob.body).toMatchObject({ principal: { type: 'user', displayName: 'Bob Brown' }, rights: [], aclRights: [] });
    await as('bob').get(`/api/v1/folders/${acme.rootFolderId}/effective-rights?principalType=user&principalId=${ids.alice}`).expect(403);
    await as('admin').get(`/api/v1/folders/${finance}/effective-rights?principalType=user&principalId=${newId()}`).expect(404);
  });

  it('a document can break inheritance alone, then restore it', async () => {
    const etag = await aclEtag('documents', doc);
    const broke = await as('admin').put(`/api/v1/documents/${doc}/acl`).set('If-Match', etag).send({ inherit: false }).expect(200);
    expect(broke.body).toMatchObject({ inherited: false });
    const copy = broke.body.entries.map((e: { principal: { type: string } }) => e.principal.type).sort();
    expect(copy).toEqual(['group', 'role']);
    const restored = await as('admin').put(`/api/v1/documents/${doc}/acl`).set('If-Match', broke.headers.etag as string).send({ inherit: true }).expect(200);
    expect(restored.body).toMatchObject({ inherited: true, inheritedFrom: { id: finance } });
    const orphan = await acme.withTenant((trx) => trx.selectFrom('acl').select('id').where('id', '=', broke.body.aclId).executeTakeFirst());
    expect(orphan).toBeUndefined();
    const activity = await as('admin').get(`/api/v1/documents/${doc}/activity`).expect(200);
    expect(activity.body.items.map((i: { action: string }) => i.action)).toContain('acl.changed');
  });

  it('named ACLs: admin.acls to write; resources can point at one', async () => {
    const hr = await groupId('hr');
    expect((await as('alice').post('/api/v1/acls').send({ name: 'HR only', entries: [{ principalType: 'group', principalId: hr, rights: rightsOf('owner') }] }).expect(403)).body.code).toBe(
      'PERMISSION_REQUIRED',
    );
    const created = await as('admin')
      .post('/api/v1/acls')
      .send({ name: 'HR only', entries: [{ principalType: 'group', principalId: hr, rights: rightsOf('owner') }] })
      .expect(201);
    await as('admin').post('/api/v1/acls').send({ name: 'hr ONLY', entries: [{ principalType: 'everyone', rights: ['readMeta'] }] }).expect(409);
    const hrFolder = await folder(acme.rootFolderId, 'HR');
    await as('admin').put(`/api/v1/folders/${hrFolder}/acl`).set('If-Match', await aclEtag('folders', hrFolder)).send({ inherit: false, aclId: created.body.id }).expect(200);
    const list = await as('admin').get('/api/v1/acls').expect(200);
    expect(list.body.items.find((a: { name: string }) => a.name === 'HR only').usage).toEqual({ folders: 1, documents: 0 });
    await as('bob').get(`/api/v1/folders/${hrFolder}`).expect(200);
    await as('ivan').get(`/api/v1/folders/${hrFolder}`).expect(404);
    // Editing the named ACL changes access everywhere it is used (and flushes caches).
    const named = await as('admin').get(`/api/v1/acls/${created.body.id}`).expect(200);
    await as('admin')
      .patch(`/api/v1/acls/${created.body.id}`)
      .set('If-Match', named.headers.etag as string)
      .send({ entries: [{ principalType: 'group', principalId: hr, rights: rightsOf('owner') }, { principalType: 'user', principalId: ids.ivan, rights: rightsOf('viewer') }] })
      .expect(200);
    await as('ivan').get(`/api/v1/folders/${hrFolder}`).expect(200);
  });

  it('principal search for the ACL editor', async () => {
    const r = await as('alice').get('/api/v1/principals?q=al').expect(200);
    expect(r.body.items.map((p: { displayName: string }) => p.displayName)).toEqual(expect.arrayContaining(['All users', 'Alice Martin']));
    const g = await as('alice').get('/api/v1/principals?q=fin&types=group').expect(200);
    expect(g.body.items).toEqual([expect.objectContaining({ type: 'group', displayName: 'finance' })]);
    const other = await as('gina', globex).get('/api/v1/principals?q=alice').expect(200);
    expect(other.body.items).toEqual([]);
  });
});

describe('identity admin (T2.05)', () => {
  it('needs admin.users / admin.roles (403 PERMISSION_REQUIRED, audited)', async () => {
    expect((await as('alice').get('/api/v1/users').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    await as('alice').post('/api/v1/groups').send({ name: 'x' }).expect(403);
    await as('alice').post('/api/v1/roles').send({ key: 'x-role', name: 'x' }).expect(403);
    const denied = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('action').where('actor_id', '=', ids.alice!).where('outcome', '=', 'denied').execute());
    expect(denied.map((d) => d.action)).toContain('permission.denied');
  });

  it('lists users with groups and roles; cross-tenant ids are 404', async () => {
    const r = await as('admin').get('/api/v1/users?q=ali').expect(200);
    expect(r.body.items).toEqual([expect.objectContaining({ displayName: 'Alice Martin', groups: [expect.objectContaining({ name: 'finance' }), expect.objectContaining({ name: 'hr' })] })]);
    await as('gina', globex).get(`/api/v1/users/${ids.alice}`).expect(404);
    const page = await as('admin').get('/api/v1/users?limit=2').expect(200);
    expect(page.body.items).toHaveLength(2);
    const next = await as('admin').get(`/api/v1/users?limit=2&cursor=${page.body.nextCursor}`).expect(200);
    expect(next.body.items[0].id).not.toBe(page.body.items[0].id);
  });

  it('local groups: create, members, delete removes its ACL entries; idp groups are read-only', async () => {
    const g = await as('admin').post('/api/v1/groups').send({ name: 'Auditors', description: 'Internal audit' }).expect(201);
    await as('admin').post('/api/v1/groups').send({ name: 'auditors' }).expect(409);
    const members = await as('admin').put(`/api/v1/groups/${g.body.id}/members`).send({ userIds: [ids.ivan, ids.audrey] }).expect(200);
    expect(members.body.members.map((m: { displayName: string }) => m.displayName)).toEqual(['Audrey Auditor', 'Ivan Nobody']);
    expect((await as('ivan').get('/api/v1/me').expect(200)).body.groups.map((x: { name: string }) => x.name)).toEqual(['Auditors']);
    await as('admin').patch(`/api/v1/groups/${await groupId('finance')}`).send({ name: 'x' }).expect(409);
    const tmp = await folder(acme.rootFolderId, 'Audit');
    await as('admin')
      .put(`/api/v1/folders/${tmp}/acl`)
      .set('If-Match', await aclEtag('folders', tmp))
      .send({ inherit: false, entries: [{ principalType: 'group', principalId: g.body.id, rights: rightsOf('owner') }, { principalType: 'role', principalId: await roleId('admin'), rights: rightsOf('owner') }] })
      .expect(200);
    await as('ivan').get(`/api/v1/folders/${tmp}`).expect(200);
    await as('admin').delete(`/api/v1/groups/${g.body.id}`).expect(204);
    await as('ivan').get(`/api/v1/folders/${tmp}`).expect(404);
    const entries = await acme.withTenant((trx) => trx.selectFrom('acl_entry').select('id').where('principal_id', '=', g.body.id).execute());
    expect(entries).toEqual([]);
  });

  it('roles: custom CRUD, system roles fixed, user roles grant permissions', async () => {
    const list = await as('admin').get('/api/v1/roles').expect(200);
    expect(list.body.items.filter((r: { system: boolean }) => r.system)).toHaveLength(4);
    await as('admin').post('/api/v1/roles').send({ key: 'bad', name: 'Bad', permissions: ['nope'] }).expect(400);
    const role = await as('admin').post('/api/v1/roles').send({ key: 'acl-admin', name: 'ACL admin', permissions: ['admin.acls'] }).expect(201);
    expect(role.body).toMatchObject({ system: false, permissions: ['admin.acls'], userCount: 0 });
    const u = await as('admin').put(`/api/v1/users/${ids.ivan}/roles`).send({ roleIds: [role.body.id] }).expect(200);
    expect(u.body.permissions).toEqual(['admin.acls']);
    expect((await as('ivan').get('/api/v1/me').expect(200)).body.permissions).toEqual(['admin.acls']);
    await as('ivan').get('/api/v1/users').expect(403);
    const adminRole = await roleId('admin');
    expect((await as('admin').delete(`/api/v1/roles/${adminRole}`).expect(409)).body.code).toBe('CONFLICT');
    await as('admin').patch(`/api/v1/roles/${adminRole}`).send({ permissions: ['audit.read'] }).expect(409);
    await as('admin').delete(`/api/v1/roles/${role.body.id}`).expect(204);
    expect((await as('ivan').get('/api/v1/me').expect(200)).body.permissions).toEqual([]);
    const perms = await as('ivan').get('/api/v1/permissions').expect(200);
    expect(perms.body.items.map((p: { key: string }) => p.key)).toContain('ingest.admin');
  });

  it('the last admin cannot lose the role nor be deactivated; nobody deactivates themselves', async () => {
    await as('admin').put(`/api/v1/users/${ids.admin}/roles`).send({ roleIds: [] }).expect(409);
    await as('admin').patch(`/api/v1/users/${ids.admin}`).send({ status: 'disabled' }).expect(409);
  });

  it('a deactivated user gets 403 ACCOUNT_DISABLED everywhere until reactivated', async () => {
    const r = await as('admin').patch(`/api/v1/users/${ids.bob}`).send({ status: 'disabled' }).expect(200);
    expect(r.body).toMatchObject({ status: 'disabled' });
    expect((await as('bob').get('/api/v1/me').expect(403)).body.code).toBe('ACCOUNT_DISABLED');
    await as('bob').get(`/api/v1/folders/${acme.rootFolderId}`).expect(403);
    await as('admin').patch(`/api/v1/users/${ids.bob}`).send({ status: 'active' }).expect(200);
    await as('bob').get('/api/v1/me').expect(200);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('details').where('action', '=', 'user.status_changed').where('resource_id', '=', ids.bob!).execute());
    expect(audit).toHaveLength(2);
  });
});

describe('authorization v1 matrix (T2.03, generated)', () => {
  // For each preset granted to a group the user is in (and to the user directly), each operation's expected
  // status follows from the preset's bits: no READ_META → 404, a missing right → 403, else success.
  const ops: { name: string; needs: number; run: (f: string, d: string) => Promise<number> }[] = [
    { name: 'GET folder', needs: Rights.READ_META, run: async (f) => (await as('matrix').get(`/api/v1/folders/${f}`)).status },
    { name: 'GET document', needs: Rights.READ_META, run: async (_f, d) => (await as('matrix').get(`/api/v1/documents/${d}`)).status },
    { name: 'GET acl', needs: Rights.READ_META, run: async (f) => (await as('matrix').get(`/api/v1/folders/${f}/acl`)).status },
    { name: 'create subfolder', needs: Rights.READ_META | Rights.CREATE, run: async (f) => (await as('matrix').post('/api/v1/folders').send({ parentId: f, name: `s-${newId()}` })).status },
    {
      name: 'rename document',
      needs: Rights.READ_META | Rights.EDIT_META,
      run: async (_f, d) => {
        const g = await as('admin').get(`/api/v1/documents/${d}`);
        return (await as('matrix').patch(`/api/v1/documents/${d}`).set('If-Match', g.headers.etag as string).send({ name: `n-${newId()}.pdf` })).status;
      },
    },
    {
      name: 'checkout',
      needs: Rights.READ_META | Rights.EDIT_CONTENT,
      run: async (_f, d) => {
        const s = (await as('matrix').post(`/api/v1/documents/${d}/checkout`)).status;
        if (s === 200) await as('matrix').delete(`/api/v1/documents/${d}/checkout`).expect(204);
        return s;
      },
    },
    {
      name: 'put acl',
      needs: Rights.READ_META | Rights.MANAGE_ACL,
      run: async (f) => (await as('matrix').put(`/api/v1/folders/${f}/acl`).set('If-Match', await aclEtag('folders', f)).send({ inherit: false })).status,
    },
    {
      name: 'trash document',
      needs: Rights.READ_META | Rights.DELETE,
      run: async (_f, d) => {
        const g = await as('admin').get(`/api/v1/documents/${d}`);
        const s = (await as('matrix').delete(`/api/v1/documents/${d}`).set('If-Match', g.headers.etag as string)).status;
        if (s === 200) await as('admin').post(`/api/v1/documents/${d}/restore`).expect(200);
        return s;
      },
    },
  ];
  const cases: [PresetName | 'none', 'user' | 'group'][] = [];
  for (const p of ['none', ...Object.keys(PRESETS)] as (PresetName | 'none')[]) for (const via of ['user', 'group'] as const) cases.push([p, via]);

  it.each(cases)('preset %s granted via %s', async (preset, via) => {
    const mask = preset === 'none' ? 0 : PRESETS[preset];
    const f = await folder(acme.rootFolderId, `M ${preset} ${via}`);
    const d = await ingest(f, `m-${preset}-${via}.pdf`);
    let principalId = ids.matrix!;
    if (via === 'group') {
      const g = await as('admin').post('/api/v1/groups').send({ name: `m-${preset}-${via}` }).expect(201);
      await as('admin').put(`/api/v1/groups/${g.body.id}/members`).send({ userIds: [ids.matrix] }).expect(200);
      principalId = g.body.id;
    }
    const entries = [{ principalType: 'role', principalId: await roleId('admin'), rights: rightsOf('owner') }];
    if (mask) entries.push({ principalType: via, principalId, rights: toWireNames(mask) });
    await as('admin').put(`/api/v1/folders/${f}/acl`).set('If-Match', await aclEtag('folders', f)).send({ inherit: false, entries }).expect(200);
    const got: Record<string, number> = {};
    const want: Record<string, number> = {};
    for (const op of ops) {
      want[op.name] = (mask & Rights.READ_META) === 0 ? 404 : (mask & op.needs) === op.needs ? (op.name === 'create subfolder' ? 201 : 200) : 403;
      got[op.name] = await op.run(f, d);
    }
    expect(got).toEqual(want);
  });
});

describe('move, trash, restore (T2.06)', () => {
  let a: string;
  let b: string;

  beforeAll(async () => {
    a = await folder(acme.rootFolderId, 'Move A');
    b = await folder(acme.rootFolderId, 'Move B');
  });

  it('moves a folder with its subtree; inherited ACLs follow the new parent', async () => {
    const child = await folder(a, 'Child');
    const grand = await folder(child, 'Grand');
    const d = await ingest(grand, 'deep.pdf');
    // B gets its own ACL: alice is Owner there
    await as('admin')
      .put(`/api/v1/folders/${b}/acl`)
      .set('If-Match', await aclEtag('folders', b))
      .send({ inherit: false, entries: [{ principalType: 'user', principalId: ids.alice, rights: rightsOf('owner') }, { principalType: 'role', principalId: await roleId('admin'), rights: rightsOf('owner') }] })
      .expect(200);
    await as('alice').get(`/api/v1/documents/${d}`).expect(200); // everyone: Viewer at the root
    await as('alice').post('/api/v1/folders').send({ parentId: grand, name: 'x' }).expect(403);
    const g = await as('admin').get(`/api/v1/folders/${child}`).expect(200);
    await as('admin').post(`/api/v1/folders/${child}/move`).send({ targetFolderId: b }).expect(428);
    const m = await as('admin').post(`/api/v1/folders/${child}/move`).set('If-Match', g.headers.etag as string).send({ targetFolderId: b }).expect(200);
    expect(m.body).toMatchObject({ parentId: b, path: `/${acme.name}/Move B/Child` });
    const gg = await as('admin').get(`/api/v1/folders/${grand}`).expect(200);
    expect(gg.body.path).toBe(`/${acme.name}/Move B/Child/Grand`);
    await folder(grand, 'Now allowed', 'alice');
    const acl = await as('alice').get(`/api/v1/documents/${d}/acl`).expect(200);
    expect(acl.body.inheritedFrom).toMatchObject({ id: b });
    // invalid moves
    const g2 = await as('admin').get(`/api/v1/folders/${child}`).expect(200);
    expect((await as('admin').post(`/api/v1/folders/${child}/move`).set('If-Match', g2.headers.etag as string).send({ targetFolderId: grand }).expect(409)).body.code).toBe('INVALID_MOVE');
    const r = await as('admin').get(`/api/v1/folders/${acme.rootFolderId}`).expect(200);
    expect((await as('admin').post(`/api/v1/folders/${acme.rootFolderId}/move`).set('If-Match', r.headers.etag as string).send({ targetFolderId: b }).expect(409)).body.code).toBe('INVALID_MOVE');
    // ivan has no CREATE on B → 404 (B is not even visible to him)
    const gi = await as('admin').get(`/api/v1/folders/${a}`).expect(200);
    await as('ivan').post(`/api/v1/folders/${a}/move`).set('If-Match', gi.headers.etag as string).send({ targetFolderId: b }).expect(403);
  });

  it('moves a document; trash and restore with guards; the trash list', async () => {
    const d = await ingest(a, 'trash-me.pdf');
    const g = await as('admin').get(`/api/v1/documents/${d}`).expect(200);
    const mv = await as('admin').post(`/api/v1/documents/${d}/move`).set('If-Match', g.headers.etag as string).send({ targetFolderId: b }).expect(200);
    expect(mv.body.folderId).toBe(b);
    // folder A is now empty of documents but has no children → can be trashed; B is not empty
    const gb = await as('admin').get(`/api/v1/folders/${b}`).expect(200);
    expect((await as('admin').delete(`/api/v1/folders/${b}`).set('If-Match', gb.headers.etag as string).expect(409)).body.code).toBe('FOLDER_NOT_EMPTY');
    // checked out by alice → others cannot trash it
    await as('alice').post(`/api/v1/documents/${d}/checkout`).expect(200);
    const g2 = await as('admin').get(`/api/v1/documents/${d}`).expect(200);
    expect((await as('admin').delete(`/api/v1/documents/${d}`).set('If-Match', g2.headers.etag as string).expect(409)).body.code).toBe('DOCUMENT_LOCKED');
    const g3 = await as('alice').get(`/api/v1/documents/${d}`).expect(200);
    const t = await as('alice').delete(`/api/v1/documents/${d}`).set('If-Match', g3.headers.etag as string).expect(200);
    expect(t.body).toMatchObject({ status: 'trashed', lock: null });
    const children = await as('alice').get(`/api/v1/folders/${b}/children`).expect(200);
    expect(children.body.items.map((i: { id: string }) => i.id)).not.toContain(d);
    const trash = await as('alice').get('/api/v1/documents?trashedBy=me').expect(200);
    expect(trash.body.items).toEqual([expect.objectContaining({ id: d, status: 'trashed', folderPath: `/${acme.name}/Move B`, trashedBy: expect.objectContaining({ id: ids.alice }) })]);
    expect((await as('bob').get('/api/v1/documents?trashedBy=me').expect(200)).body.items).toEqual([]);
    await as('bob').get(`/api/v1/documents?trashedBy=${ids.alice}`).expect(403);
    const restored = await as('alice').post(`/api/v1/documents/${d}/restore`).expect(200);
    expect(restored.body.status).toBe('active');
    const activity = await as('alice').get(`/api/v1/documents/${d}/activity`).expect(200);
    expect(activity.body.items.map((i: { action: string }) => i.action)).toEqual(expect.arrayContaining(['document.moved', 'document.trashed', 'document.restored']));
    // folder trash and restore
    const empty = await folder(a, 'Empty');
    const ge = await as('admin').get(`/api/v1/folders/${empty}`).expect(200);
    await as('admin').delete(`/api/v1/folders/${empty}`).set('If-Match', ge.headers.etag as string).expect(204);
    await as('admin').get(`/api/v1/folders/${empty}`).expect(404);
    await as('admin').post(`/api/v1/folders/${empty}/restore`).expect(200);
    await as('admin').get(`/api/v1/folders/${empty}`).expect(200);
  });

  it('moves a 10k-folder subtree in under 2 s', async () => {
    const big = await folder(acme.rootFolderId, 'Big');
    const target = await folder(acme.rootFolderId, 'Big target');
    await acme.withTenant(async (trx) => {
      const root = await trx.selectFrom('folder').select(['path', 'acl_id']).where('id', '=', big).executeTakeFirstOrThrow();
      // 100 folders under Big, 99 under each of those = 10,000 nodes.
      await sql`
        with l1 as (
          insert into folder (tenant_id, id, parent_id, name, path, acl_id)
          select ${acme.id}::uuid, x.id, ${big}::uuid, 'L1-' || x.g, (${root.path}::text || '.' || replace(x.id::text, '-', ''))::ltree, ${root.acl_id}::uuid
            from (select gen_random_uuid() as id, g from generate_series(1, 100) g) x
          returning id, path)
        insert into folder (tenant_id, id, parent_id, name, path, acl_id)
        select ${acme.id}::uuid, x.id, x.parent_id, 'L2-' || x.g, (x.parent_path::text || '.' || replace(x.id::text, '-', ''))::ltree, ${root.acl_id}::uuid
          from (select gen_random_uuid() as id, l1.id as parent_id, l1.path as parent_path, g from l1, generate_series(1, 99) g) x`.execute(trx);
    });
    const g = await as('admin').get(`/api/v1/folders/${big}`).expect(200);
    const t0 = performance.now();
    const m = await as('admin').post(`/api/v1/folders/${big}/move`).set('If-Match', g.headers.etag as string).send({ targetFolderId: target }).expect(200);
    const ms = performance.now() - t0;
    expect(m.body.path).toBe(`/${acme.name}/Big target/Big`);
    expect(ms).toBeLessThan(2000);
    const stale = await acme.withTenant((trx) =>
      sql<{ n: string }>`select count(*) as n from folder where path <@ (select path from folder where id = ${big}::uuid) and id <> ${big}::uuid`.execute(trx),
    );
    expect(Number(stale.rows[0]!.n)).toBe(10_000);
  });
});

describe('break-glass and capture overlay (T2.03)', () => {
  it('acl.break_glass holders get time-boxed read access with a reason; audited high', async () => {
    const hrOnly = await folder(acme.rootFolderId, 'Payroll');
    const d = await ingest(hrOnly, 'payroll.pdf');
    await as('admin')
      .put(`/api/v1/folders/${hrOnly}/acl`)
      .set('If-Match', await aclEtag('folders', hrOnly))
      .send({ inherit: false, entries: [{ principalType: 'group', principalId: await groupId('hr'), rights: rightsOf('owner') }] })
      .expect(200);
    await as('admin').get(`/api/v1/documents/${d}`).expect(404);
    await as('alice').post(`/api/v1/documents/${d}/break-glass`).send({ reason: 'Need it for the audit' }).expect(403);
    await as('admin').post(`/api/v1/documents/${d}/break-glass`).send({ reason: 'short' }).expect(400);
    const bg = await as('admin').post(`/api/v1/documents/${d}/break-glass`).send({ reason: 'Incident 42: verify payroll file', minutes: 10 }).expect(201);
    expect(bg.body.documentId).toBe(d);
    const r = await as('admin').get(`/api/v1/documents/${d}`).expect(200);
    expect(r.body.rights).toEqual(['readMeta', 'readContent', 'download']);
    const audit = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('details').where('action', '=', 'document.break_glass').where('resource_id', '=', d).executeTakeFirstOrThrow());
    expect(audit.details).toMatchObject({ severity: 'high', reason: 'Incident 42: verify payroll file' });
  });
});

describe('security regressions (T2.08)', () => {
  it('cross-tenant ids are 404 on every new route', async () => {
    const f = acme.rootFolderId;
    const g = await groupId('finance');
    for (const url of [`/api/v1/folders/${f}/acl`, `/api/v1/folders/${f}/effective-rights`, `/api/v1/users/${ids.alice}`, `/api/v1/groups/${g}`, `/api/v1/roles/${await roleId('admin')}`]) {
      const r = await as('gina', globex).get(url);
      expect([url, r.status]).toEqual([url, 404]);
    }
    await as('gina', globex).put(`/api/v1/folders/${f}/acl`).set('If-Match', 'W/"1"').send({ inherit: true }).expect(404);
    await as('gina', globex).patch(`/api/v1/users/${ids.alice}`).send({ status: 'disabled' }).expect(404);
    await as('gina', globex).put(`/api/v1/groups/${g}/members`).send({ userIds: [] }).expect(404);
    const gf = await as('gina', globex).get(`/api/v1/folders/${globex.rootFolderId}`).expect(200);
    await as('gina', globex).post(`/api/v1/folders/${globex.rootFolderId}/move`).set('If-Match', gf.headers.etag as string).send({ targetFolderId: f }).expect(409);
  });

  it('a globex admin cannot put acme principals into a globex ACL', async () => {
    const gf = await as('gina', globex).post('/api/v1/folders').send({ parentId: globex.rootFolderId, name: 'G' }).expect(201);
    const etag = (await as('gina', globex).get(`/api/v1/folders/${gf.body.id}/acl`).expect(200)).headers.etag as string;
    await as('gina', globex)
      .put(`/api/v1/folders/${gf.body.id}/acl`)
      .set('If-Match', etag)
      .send({ inherit: false, entries: [{ principalType: 'user', principalId: ids.alice, rights: rightsOf('owner') }, { principalType: 'role', principalId: await roleId('admin', globex), rights: rightsOf('owner') }] })
      .expect(400);
  });
});

// Last: it tampers with acme's audit log.
describe('audit sealer, GET /audit and verification (T2.07)', () => {
  it('seals every event in a per-tenant hash chain; GET /audit needs audit.read and shows seal positions', async () => {
    const seals = app.get(AuditSealService);
    const first = await acme.withTenant((trx) => seals.seal(trx));
    expect(first.sealed).toBeGreaterThan(50);
    expect(await acme.withTenant((trx) => seals.seal(trx))).toMatchObject({ sealed: 0, headSeq: first.headSeq });
    await globex.withTenant((trx) => seals.seal(trx));
    expect((await as('ivan').get('/api/v1/audit').expect(403)).body.code).toBe('PERMISSION_REQUIRED');
    const page = await as('audrey').get('/api/v1/audit?action=acl.&limit=5').expect(200);
    expect(page.body.items.length).toBe(5);
    expect(page.body.items.every((e: { action: string; sealSeq: number | null }) => e.action.startsWith('acl.') && e.sealSeq !== null)).toBe(true);
    expect(page.body.items[0].actor).toMatchObject({ type: 'user', displayName: 'Ada Admin' });
    const next = await as('audrey').get(`/api/v1/audit?action=acl.&limit=5&cursor=${page.body.nextCursor}`).expect(200);
    expect(next.body.items[0].id).not.toBe(page.body.items[4].id);
    const byDoc = await as('audrey').get(`/api/v1/audit?actorId=${ids.alice}&outcome=denied`).expect(200);
    expect(byDoc.body.items.every((e: { outcome: string }) => e.outcome === 'denied')).toBe(true);
    // globex sees only its own chain and events
    const g = await as('gina', globex).get('/api/v1/audit?limit=100').expect(200);
    expect(JSON.stringify(g.body)).not.toContain(acme.id);
    const queried = await acme.withTenant((trx) => trx.selectFrom('audit_event').select('id').where('action', '=', 'audit.queried').where('actor_id', '=', ids.audrey!).execute());
    expect(queried.length).toBeGreaterThanOrEqual(3);
  });

  it('verify is OK; a row changed behind the app (superuser, trigger bypassed) is detected', async () => {
    const ok = await as('audrey').get('/api/v1/audit/verify').expect(200);
    expect(ok.body).toMatchObject({ ok: true, mismatch: null });
    expect(ok.body.sealed).toBeGreaterThan(50);
    const su = Db.connect({ connectionString: db.server.url('postgres', db.name), max: 1 });
    try {
      await su.tx({ tenantId: acme.id }, async (trx) => {
        await sql`set local session_replication_role = replica`.execute(trx);
        await sql`update audit_event set details = details || '{"tampered": true}'::jsonb
                   where id = (select audit_id from audit_seal where tenant_id = ${acme.id}::uuid and seq = 3)`.execute(trx);
      });
    } finally {
      await su.destroy();
    }
    const bad = await as('audrey').get('/api/v1/audit/verify').expect(200);
    expect(bad.body).toMatchObject({ ok: false, mismatch: { seq: 3, reason: 'hash_mismatch' } });
    expect((await as('gina', globex).get('/api/v1/audit/verify').expect(200)).body.ok).toBe(true);
    // the app roles cannot tamper: audit_event and audit_seal are insert-only
    await expect(acme.withTenant((trx) => sql`update audit_seal set hash = repeat('0', 64) where seq = 1`.execute(trx))).rejects.toThrow();
    await expect(acme.withTenant((trx) => sql`delete from audit_event where true`.execute(trx))).rejects.toThrow();
  });
});
