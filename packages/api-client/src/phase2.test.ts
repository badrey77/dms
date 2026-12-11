import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  RIGHT_PRESETS,
  cancelIngestJob,
  getAcl,
  getDocumentWithEtag,
  getEffectiveRights,
  getMeWithAccess,
  getRootFolder,
  isCancellable,
  isRetryable,
  listAdminUsers,
  listFolderChildren,
  listMyIngestJobs,
  listMyTrash,
  listRoles,
  moveItem,
  normalizeRights,
  presetOf,
  putAcl,
  restoreDocument,
  retryIngestJob,
  searchPrincipals,
  setUserRoles,
  createRole,
  setUserStatus,
  deleteRole,
  trashItem,
} from './index';
import { MOCK_IDS, handlers, resetMockData, setMockUser } from './mocks';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0');
  localStorage.setItem('dms.mock.sample', 'phase2');
  resetMockData();
});

const as = (username: string) => setMockUser('acme', username);

async function folderByName(parentId: string, name: string) {
  const page = await listFolderChildren(parentId, { limit: 200 });
  const item = page.items.find((i) => i.name === name);
  if (!item) throw new Error(`${name} not visible`);
  return item;
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    return e instanceof ApiError ? e.status : -1;
  }
}

describe('rights helpers', () => {
  it('presets match conception §2.1 and are detected back', () => {
    expect(RIGHT_PRESETS.reader).toEqual(['readMeta', 'readContent', 'download']);
    expect(presetOf(['download', 'readMeta', 'readContent'])).toBe('reader');
    expect(presetOf(['readMeta', 'download'])).toBeNull();
    expect(presetOf(RIGHT_PRESETS.owner)).toBe('owner');
    expect(normalizeRights(['delete', 'readMeta', 'readMeta'])).toEqual(['readMeta', 'delete']);
  });

  it('retryable / cancellable', () => {
    const err = { stage: 'scan' as const, code: 'MALWARE' as const, message: '', attempt: 1, at: '', retryable: false };
    expect(isRetryable({ status: 'failed', errors: [err] })).toBe(false);
    expect(isRetryable({ status: 'failed', errors: [{ ...err, retryable: true }] })).toBe(true);
    expect(isRetryable({ status: 'completed', errors: [] })).toBe(false);
    expect(isCancellable({ status: 'running' })).toBe(true);
    expect(isCancellable({ status: 'failed' })).toBe(false);
  });
});

describe('Phase 2 mocks: per-user rights (demo seed)', () => {
  it('bob sees HR but not Finance; a Finance document is 404 for him', async () => {
    as('alice');
    const root = await getRootFolder();
    const finance = await folderByName(root.id, 'Finance');
    const docs = await listFolderChildren(finance.id);
    const budget = docs.items.find((i) => i.name === 'Budget-2027.pdf')!;
    expect(budget.rights).toContain('manageAcl');

    resetMockData(); // the world is reloaded from localStorage, as after a page reload
    as('bob');
    const names = (await listFolderChildren(root.id)).items.map((i) => i.name);
    expect(names).toContain('HR');
    expect(names).not.toContain('Finance');
    expect(await status(getDocumentWithEtag(budget.id))).toBe(404);
  });

  it('alice breaks inheritance and grants bob Reader: bob can read and download, not check out', async () => {
    as('alice');
    const root = await getRootFolder();
    const finance = await folderByName(root.id, 'Finance');
    const budget = (await listFolderChildren(finance.id)).items.find((i) => i.name === 'Budget-2027.pdf')!;
    const { data: acl, etag } = await getAcl('document', budget.id);
    expect(acl.inherited).toBe(true);
    expect(acl.inheritedFrom?.name).toBe('Finance');
    expect(acl.entries.map((e) => e.principal.displayName)).toEqual(['finance', 'Administrator']);

    const bob = (await searchPrincipals('bob')).items.find((p) => p.type === 'user')!;
    const entries = [
      ...acl.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
      { principalType: bob.type, principalId: bob.id, rights: [...RIGHT_PRESETS.reader] },
    ];
    const saved = await putAcl('document', budget.id, { inherit: false, entries }, etag);
    expect(saved.data.inherited).toBe(false);
    // Stale ETag → 412.
    expect(await status(putAcl('document', budget.id, { inherit: false, entries }, etag))).toBe(412);
    const eff = await getEffectiveRights('document', budget.id, { type: 'user', id: bob.id });
    expect(eff.rights).toEqual(['readMeta', 'readContent', 'download']);

    as('bob');
    const { data: doc } = await getDocumentWithEtag(budget.id);
    expect(doc.rights).toEqual(['readMeta', 'readContent', 'download']);
    expect(await status(getAcl('document', budget.id))).toBe(200);
    expect(await status(putAcl('document', budget.id, { inherit: true }, saved.etag))).toBe(403);

    as('alice');
    const restored = await putAcl('document', budget.id, { inherit: true }, saved.etag);
    expect(restored.data.inherited).toBe(true);
    as('bob');
    expect(await status(getDocumentWithEtag(budget.id))).toBe(404);
  });

  it('move, trash and restore with activity; specific 403 / 409', async () => {
    as('alice');
    const root = await getRootFolder();
    const finance = await folderByName(root.id, 'Finance');
    const archive = await folderByName(finance.id, 'Archive');
    // alice is in finance and hr (CORE demo seed); maria (finance only) does not see HR.
    as('maria');
    expect(await status(folderByName(root.id, 'HR'))).toBe(-1);
    as('alice');
    const q4 = (await listFolderChildren(finance.id)).items.find((i) => i.name === 'Q4-report.pdf')!;
    await moveItem('document', q4.id, { targetFolderId: archive.id });
    expect((await listFolderChildren(archive.id)).items.map((i) => i.name)).toContain('Q4-report.pdf');
    // Moving a folder into itself is a 409.
    expect(await status(moveItem('folder', finance.id, { targetFolderId: archive.id }))).toBe(409);
    // Root is "everyone: Viewer": alice cannot move into it.
    expect(await status(moveItem('document', q4.id, { targetFolderId: root.id }))).toBe(403);

    await trashItem('document', q4.id);
    expect((await listFolderChildren(archive.id)).items.map((i) => i.name)).not.toContain('Q4-report.pdf');
    const trash = await listMyTrash();
    expect(trash.items.map((i) => i.name)).toEqual(['Q4-report.pdf']);
    expect(trash.items[0]!.folderPath).toBe('/Finance/Archive');
    await restoreDocument(q4.id);
    expect((await listMyTrash()).items).toHaveLength(0);
    // Non-empty folders cannot be trashed.
    expect(await status(trashItem('folder', archive.id))).toBe(409);
  });
});

describe('Phase 2 mocks: admin', () => {
  it('only admins list users; disabling makes every call 403 ACCOUNT_DISABLED', async () => {
    as('alice');
    expect(await status(listAdminUsers())).toBe(403);
    expect((await getMeWithAccess()).permissions).toEqual([]);

    as('admin');
    const me = await getMeWithAccess();
    expect(me.roles?.map((r) => r.key)).toEqual(['admin']);
    expect(me.permissions).toContain('admin.users');
    const users = await listAdminUsers();
    expect(users.items.map((u) => u.displayName)).toContain('Bob Brown');
    await setUserStatus(MOCK_IDS.bob, 'disabled');
    expect(await status(setUserStatus(MOCK_IDS.admin, 'disabled'))).toBe(409);

    as('bob');
    const err = await getRootFolder().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe('ACCOUNT_DISABLED');

    as('admin');
    await setUserStatus(MOCK_IDS.bob, 'active');
    as('bob');
    expect(await status(getRootFolder())).toBe(200);
  });

  it('roles: assign indexer to ivan; custom role CRUD; system roles are protected', async () => {
    as('admin');
    const indexer = (await listRoles()).items.find((r) => r.key === 'indexer')!;
    const updated = await setUserRoles(MOCK_IDS.ivan, [indexer.id]);
    expect(updated.roles.map((r) => r.key)).toEqual(['indexer']);
    const roles = await listRoles();
    expect(roles.items.find((r) => r.key === 'indexer')?.userCount).toBe(1);
    const role = await createRole({ key: 'scanner', name: 'Scanner', permissions: ['capture.review'] });
    expect(await status(createRole({ key: 'scanner', name: 'Again', permissions: [] }))).toBe(409);
    expect(await status(deleteRole(roles.items.find((r) => r.key === 'admin')!.id))).toBe(409);
    await deleteRole(role.id);
    expect((await listRoles()).items.map((r) => r.key)).not.toContain('scanner');
  });
});

describe('Phase 2 mocks: my uploads', () => {
  it('lists my jobs; retries a retryable failure; cancel is refused once final', async () => {
    as('alice');
    const page = await listMyIngestJobs({ status: 'failed' });
    expect(page.items).toHaveLength(1);
    const job = page.items[0]!;
    expect(isRetryable(job)).toBe(true);
    const retried = await retryIngestJob(job.id);
    expect(retried.status).toBe('queued');
    expect(await status(retryIngestJob(job.id))).toBe(409);
    const done = (await listMyIngestJobs()).items.find((j) => j.id === job.id)!;
    expect(done.status).toBe('completed');
    expect(await status(cancelIngestJob(job.id))).toBe(409);

    as('bob');
    expect((await listMyIngestJobs()).items).toHaveLength(0);
  });
});
