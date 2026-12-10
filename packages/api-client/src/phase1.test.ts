import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  cancelCheckout,
  checkinDocument,
  checkoutDocument,
  createFolder,
  createIngest,
  etagOf,
  getDocumentWithEtag,
  getIngestJob,
  getRootFolder,
  isIngestFinal,
  listDocumentActivity,
  listDocumentVersions,
  listFolderChildren,
  pageImageUrl,
  renameDocument,
  uploadFile,
  type FolderChildItem,
} from './index';
import { handlers, resetMockData } from './mocks';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0'); // jobs finish on the first poll
  resetMockData();
  window.history.replaceState(null, '', '/');
});

async function ingestOne(folderId: string, name: string, type: string) {
  const uploadId = await uploadFile(new File(['%PDF-1.7 fake'], name, { type }));
  const job = await createIngest({ uploadIds: [uploadId], targetFolderId: folderId });
  return getIngestJob(job.id);
}

describe('Phase 1 mocks: upload → ingest → document', () => {
  it('creates a folder, uploads a PDF and finds an active document with 3 pages', async () => {
    const root = await getRootFolder();
    const finance = await createFolder({ parentId: root.id, name: 'Finance' });
    await expect(createFolder({ parentId: root.id, name: 'finance' })).rejects.toMatchObject({ status: 409, code: 'NAME_CONFLICT' });

    const job = await ingestOne(finance.id, 'invoice-acme.pdf', 'application/pdf');
    expect(isIngestFinal(job)).toBe(true);
    expect(job.status).toBe('completed');
    expect(job.stages).toEqual(['scan', 'register', 'normalize', 'file']);

    const children = await listFolderChildren(finance.id);
    const row = children.items[0] as FolderChildItem;
    expect(row).toMatchObject({ kind: 'document', name: 'invoice-acme.pdf', status: 'active', lock: null });
    expect(row.rowVersion).toBeTypeOf('number');
    expect(row).toMatchObject({ currentVersionNo: 1, mime: 'application/pdf', pageCount: 3, failureReason: null });

    const { data: doc, etag } = await getDocumentWithEtag(row.id);
    expect(doc.currentVersion?.pageCount).toBe(3);
    expect(etag).toBe(etagOf(row.rowVersion!));
    expect(pageImageUrl(doc.id, 2, { size: 'thumb', version: 1 })).toBe(`/api/v1/documents/${doc.id}/pages/2?size=thumb&version=1`);
  });

  it('fails an EICAR upload with MALWARE and creates no document', async () => {
    const root = await getRootFolder();
    const job = await ingestOne(root.id, 'eicar.pdf', 'application/pdf');
    expect(job.status).toBe('failed');
    expect(job.errors[0]).toMatchObject({ stage: 'scan', code: 'MALWARE' });
    expect((await listFolderChildren(root.id)).items).toHaveLength(0);
  });

  it('rename needs If-Match and rejects a stale ETag with 412', async () => {
    const root = await getRootFolder();
    const job = await ingestOne(root.id, 'a.png', 'image/png');
    const id = job.documentId!;
    const { etag } = await getDocumentWithEtag(id);
    await expect(renameDocument(id, { name: 'B' })).rejects.toMatchObject({ status: 428 });
    await renameDocument(id, { name: 'ACME INV-4471' }, { headers: { 'If-Match': etag! } });
    const stale = await renameDocument(id, { name: 'Other' }, { headers: { 'If-Match': etag! } }).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(ApiError);
    expect((stale as ApiError).code).toBe('VERSION_CONFLICT');
  });

  it('checkout → check-in with a file → v2, lock released, activity newest first', async () => {
    const root = await getRootFolder();
    const id = (await ingestOne(root.id, 'invoice-acme.pdf', 'application/pdf')).documentId!;

    const lock = await checkoutDocument(id);
    expect(lock.lockedBy.displayName).toBe('Alice Martin');
    const { etag } = await getDocumentWithEtag(id);
    const uploadId = await uploadFile(new File(['v2'], 'invoice-acme-v2.pdf', { type: 'application/pdf' }));
    const accepted = await checkinDocument(
      id,
      { uploadId, comment: 'corrected total' },
      { headers: { 'If-Match': etag!, 'Idempotency-Key': 'k-1' } },
    );
    if (!('ingestJobId' in accepted)) throw new Error('expected 202 check-in with an ingest job');
    const job = await getIngestJob(accepted.ingestJobId);
    expect(job).toMatchObject({ status: 'completed', profile: 'new_version', versionNo: 2 });

    const { data: doc } = await getDocumentWithEtag(id);
    expect(doc.currentVersion?.versionNo).toBe(2);
    expect(doc.lock).toBeNull();

    const versions = await listDocumentVersions(id);
    expect(versions.items.map((v) => [v.versionNo, v.comment])).toEqual([
      [2, 'corrected total'],
      [1, null],
    ]);
    const activity = await listDocumentActivity(id);
    expect(activity.items.map((a) => a.action)).toEqual(['document.checked_in', 'document.checked_out', 'document.created']);
  });

  it('cancel checkout releases the lock', async () => {
    const root = await getRootFolder();
    const id = (await ingestOne(root.id, 'x.pdf', 'application/pdf')).documentId!;
    await checkoutDocument(id);
    await cancelCheckout(id);
    expect((await getDocumentWithEtag(id)).data.lock).toBeNull();
  });
});
