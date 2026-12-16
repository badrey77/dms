import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  createAnnotation,
  createOperation,
  deleteAnnotation,
  etagOf,
  getDocumentVersionMetadata,
  getOperation,
  getRootFolder,
  listAnnotations,
  listFolderChildren,
  listStamps,
  updateAnnotation,
} from './index';
import { handlers, resetMockData, setMockUser } from './mocks';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.sample', 'phase6');
  resetMockData();
  setMockUser('acme', 'alice');
});

async function child(parent: string, name: string) {
  return (await listFolderChildren(parent, { limit: 200 })).items.find((i) => i.name === name)!;
}
async function invoice() {
  const finance = await child((await getRootFolder()).id, 'Finance');
  return child((await child(finance.id, 'Invoices 2026')).id, 'ACME INV-4471.pdf');
}

describe('Phase 6 mocks (annotations, stamps, operations, version metadata)', () => {
  it('lists the default stamps and the annotations of v1 as read-only', async () => {
    expect((await listStamps()).items.map((s) => s.label)).toEqual(['APPROVED', 'REJECTED', 'PAID', 'CONFIDENTIAL']);
    const doc = await invoice();
    const v1 = await listAnnotations(doc.id, { version: 1 });
    expect(v1.isCurrent).toBe(false);
    expect(v1.items).toHaveLength(2);
    expect(v1.items.every((a) => !a.canEdit)).toBe(true);
    expect((await listAnnotations(doc.id)).items).toHaveLength(0);
  });

  it('creates, patches (If-Match) and deletes; old versions answer VERSION_NOT_CURRENT; redactions are pending', async () => {
    const doc = await invoice();
    const note = await createAnnotation(doc.id, { type: 'note', geometry: { page: 1, x: 0.1, y: 0.1, w: 0.04, h: 0.03 }, payload: { text: 'check VAT' } });
    expect(note.canEdit).toBe(true);
    await expect(updateAnnotation(doc.id, note.id, { payload: { text: 'x' } })).rejects.toMatchObject({ status: 428 });
    const patched = await updateAnnotation(doc.id, note.id, { payload: { text: 'checked' } }, { headers: { 'If-Match': etagOf(note.rowVersion) } });
    expect(patched.rowVersion).toBe(2);
    const redaction = await createAnnotation(doc.id, { type: 'redaction', geometry: { page: 3, x: 0.1, y: 0.4, w: 0.5, h: 0.03 }, payload: { reasonCode: 'financial' } });
    expect(redaction.status).toBe('pending');
    await expect(createAnnotation(doc.id, { type: 'rectangle', geometry: { page: 1, x: 0.9, y: 0.1, w: 0.3, h: 0.1 } })).rejects.toBeInstanceOf(ApiError);
    await expect(createAnnotation(doc.id, { type: 'rectangle', geometry: { page: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.1 } }, { version: 1 })).rejects.toMatchObject({ code: 'VERSION_NOT_CURRENT' });
    await deleteAnnotation(doc.id, note.id);
    expect((await listAnnotations(doc.id)).items.map((a) => a.type)).toEqual(['redaction']);
  });

  it('rebuilds metadata as of a version', async () => {
    const doc = await invoice();
    const v1 = await getDocumentVersionMetadata(doc.id, 1);
    const v2 = await getDocumentVersionMetadata(doc.id, 2);
    expect(v1.reconstructed).toBe(true);
    expect(v1.values.amount).not.toEqual(v2.values.amount);
  });

  it('runs a bulk move: queued, running, then partial with the checked-out document failing', async () => {
    const finance = await child((await getRootFolder()).id, 'Finance');
    const toFile = await child(finance.id, 'To file');
    const archive = await child(finance.id, 'Archive 2026');
    const docs = (await listFolderChildren(toFile.id, { limit: 50 })).items.map((i) => i.id);
    expect(docs).toHaveLength(4);
    const accepted = await createOperation({ type: 'move', documentIds: docs, targetFolderId: archive.id });
    expect(accepted.status).toBe('queued');
    const first = await getOperation(accepted.id);
    expect(first.status).toBe('running');
    const last = await getOperation(accepted.id);
    expect(last.status).toBe('partial');
    expect(last.counts).toEqual({ total: 4, done: 3, failed: 1, pending: 0 });
    expect(last.items.find((i) => i.status === 'failed')?.errorCode).toBe('DOCUMENT_LOCKED');
    expect((await listFolderChildren(archive.id, { limit: 50 })).items).toHaveLength(3);
    setMockUser('acme', 'bob');
    await expect(getOperation(accepted.id)).rejects.toMatchObject({ status: 404 });
  });
});
