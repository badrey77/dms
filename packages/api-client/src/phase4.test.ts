import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  changeDocumentTemplate,
  createDocumentLink,
  createTag,
  createTemplate,
  deleteDocumentLink,
  fieldKeyOfPath,
  getDocumentMetadata,
  getMetadataHistory,
  getRootFolder,
  getTemplate,
  isValidKey,
  keyFromLabel,
  listDocumentLinks,
  listFolderChildren,
  listTemplates,
  putDocumentMetadata,
  putDocumentTags,
  searchDocumentsByName,
  searchTags,
  updateTemplate,
  type TemplateFieldInput,
} from './index';
import { handlers, resetMockData, setMockUser } from './mocks';

const server = setupServer(...handlers);
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('dms.mock.stageMs', '0');
  localStorage.setItem('dms.mock.sample', 'phase4');
  resetMockData();
});

async function findDoc(path: string[], name: string) {
  let folderId = (await getRootFolder()).id;
  for (const segment of path) folderId = (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === segment)!.id;
  return (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === name)!.id;
}

async function failure(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected a failure');
}

const field = (key: string, label: string, type: TemplateFieldInput['type'], extra: Partial<TemplateFieldInput> = {}): TemplateFieldInput => ({
  key,
  label,
  type,
  required: false,
  multi: false,
  multiline: false,
  description: null,
  validation: {},
  retired: false,
  ...extra,
});

const invoiceFields = () => [
  field('invoiceNo', 'Invoice no', 'text', { required: true, validation: { regex: 'INV-\\d+' } }),
  field('vendor', 'Vendor', 'text'),
  field('amount', 'Amount', 'money', { validation: { currency: 'EUR' } }),
  field('date', 'Date', 'date', { required: true }),
];

async function asAdmin<T>(fn: () => Promise<T>): Promise<T> {
  setMockUser('acme', 'admin');
  try {
    return await fn();
  } finally {
    setMockUser('acme', 'alice');
  }
}

describe('helpers', () => {
  it('maps 422 paths to field keys', () => {
    const keys = ['invoiceNo', 'amount'];
    expect(fieldKeyOfPath('values.invoiceNo', keys)).toBe('invoiceNo');
    expect(fieldKeyOfPath('/values/amount', keys)).toBe('amount');
    expect(fieldKeyOfPath('values[amount]', keys)).toBe('amount');
    expect(fieldKeyOfPath("values['amount'].amount", keys)).toBe('amount');
    expect(fieldKeyOfPath('values.amount.amount', keys)).toBe('amount');
    expect(fieldKeyOfPath('invoiceNo', keys)).toBe('invoiceNo');
    expect(fieldKeyOfPath('values.other', keys)).toBeNull();
    expect(fieldKeyOfPath('', keys)).toBeNull();
  });

  it('derives keys from labels', () => {
    expect(keyFromLabel('Invoice no')).toBe('invoiceNo');
    expect(keyFromLabel('Montant TTC (€)')).toBe('montantTtc');
    expect(keyFromLabel('2nd date')).toBe('f2ndDate');
    expect(isValidKey('invoiceNo')).toBe(true);
    expect(isValidKey('Invoice')).toBe(false);
    expect(isValidKey('in voice')).toBe(false);
  });
});

describe('templates (T4.01)', () => {
  it('lists, creates (admin.templates only) and reads a template with its ETag', async () => {
    expect((await listTemplates()).items.map((t) => t.name)).toEqual(['Contract']);
    const denied = await failure(createTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    expect(denied.status).toBe(403);

    const created = await asAdmin(() => createTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    expect(created.etag).toBe('W/"1"');
    expect(created.data.fields.map((f) => [f.key, f.sortOrder])).toEqual([
      ['invoiceNo', 0],
      ['vendor', 1],
      ['amount', 2],
      ['date', 3],
    ]);
    const read = await getTemplate(created.data.id);
    expect(read.data.name).toBe('Invoice');

    const dup = await asAdmin(() => failure(createTemplate({ key: 'invoice', name: 'Invoice 2', description: null, fields: [] })));
    expect(dup.status).toBe(409);
    expect(dup.code).toBe('TEMPLATE_KEY_TAKEN');
  });

  it('validates fields (422 per field path)', async () => {
    const e = await asAdmin(() =>
      failure(createTemplate({ key: 'x', name: 'X', description: null, fields: [field('a', '', 'text'), field('a', 'A', 'enum'), field('b', 'B', 'text', { validation: { regex: '(' } })] })),
    );
    expect(e.status).toBe(422);
    expect((e.problem.errors as Array<{ path: string }>).map((x) => x.path)).toEqual([
      'fields[0].label',
      'fields[1].key',
      'fields[1].validation.enum',
      'fields[2].validation.regex',
    ]);
  });

  it('accepts additive changes and refuses breaking ones (D-21), with If-Match', async () => {
    const { data: t, etag } = await asAdmin(() => createTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    const fields = t.fields.map((f) => ({ ...f }));
    // Reorder + relabel + a new field: fine.
    const reordered = [fields[0]!, fields[1]!, fields[3]!, { ...fields[2]!, label: 'Total' }, field('paid', 'Paid', 'boolean')];
    const ok = await asAdmin(() => updateTemplate(t.id, { name: 'Invoice', description: null, status: 'active', fields: reordered }, etag));
    expect(ok.data.fields.map((f) => f.key)).toEqual(['invoiceNo', 'vendor', 'date', 'amount', 'paid']);
    expect(ok.data.fields[3]!.label).toBe('Total');
    expect(ok.etag).toBe('W/"2"');

    const stale = await asAdmin(() => failure(updateTemplate(t.id, { name: 'Invoice', description: null, status: 'active', fields: reordered }, etag)));
    expect(stale.status).toBe(412);

    const typeChange = ok.data.fields.map((f) => (f.key === 'vendor' ? { ...f, type: 'number' as const } : f));
    const breaking = await asAdmin(() => failure(updateTemplate(t.id, { name: 'Invoice', description: null, status: 'active', fields: typeChange }, ok.etag)));
    expect(breaking.status).toBe(422);
    expect(breaking.code).toBe('TEMPLATE_CHANGE_NOT_ADDITIVE');

    const removed = await asAdmin(() =>
      failure(updateTemplate(t.id, { name: 'Invoice', description: null, status: 'active', fields: ok.data.fields.slice(1) }, ok.etag)),
    );
    expect(removed.code).toBe('TEMPLATE_CHANGE_NOT_ADDITIVE');
  });
});

describe('document metadata (T4.02, T4.05)', () => {
  it('sets a template, validates values (422 per field), saves with If-Match (412 when stale) and records history', async () => {
    const { data: t } = await asAdmin(() => createTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const start = await getDocumentMetadata(id);
    expect(start.data.template).toBeNull();
    expect(start.etag).toMatch(/^W\/"\d+"$/);

    const withTemplate = await changeDocumentTemplate(id, { templateId: t.id, mapping: {} }, start.etag);
    expect(withTemplate.data.template?.name).toBe('Invoice');
    expect(withTemplate.etag).not.toBe(start.etag);

    const bad = await failure(putDocumentMetadata(id, { values: { invoiceNo: '4471', amount: { amount: '12a', currency: 'EUR' } } }, withTemplate.etag));
    expect(bad.status).toBe(422);
    const paths = (bad.problem.errors as Array<{ path: string }>).map((e) => e.path);
    expect(paths).toEqual(['values.invoiceNo', 'values.amount', 'values.date']);

    const saved = await putDocumentMetadata(id, { values: { invoiceNo: 'INV-4471', date: '2026-11-02', amount: { amount: '1240.00', currency: 'EUR' } } }, withTemplate.etag);
    expect(saved.data.values).toMatchObject({ invoiceNo: 'INV-4471', amount: { amount: '1240.00', currency: 'EUR' } });

    const stale = await failure(putDocumentMetadata(id, { values: { invoiceNo: 'INV-1', date: '2026-11-02' } }, withTemplate.etag));
    expect(stale.status).toBe(412);
    expect(stale.code).toBe('VERSION_CONFLICT');
    const missing = await failure(putDocumentMetadata(id, { values: {} }, null));
    expect(missing.status).toBe(428);

    const history = await getMetadataHistory(id);
    expect(history.items.map((h) => h.action)).toEqual(['metadata.updated', 'template.changed']);
    expect(history.items[0]!.actor?.displayName).toBe('Alice Martin');
    expect(history.items[0]!.changes.find((c) => c.field === 'invoiceNo')).toMatchObject({ label: 'Invoice no', before: null, after: 'INV-4471' });
  });

  it('moves mapped values when the template changes and drops the others', async () => {
    const id = await findDoc(['HR'], 'Employee-handbook.pdf');
    const { data: inv } = await asAdmin(() =>
      createTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: [field('ref', 'Reference', 'text'), field('when', 'When', 'date')] }),
    );
    const start = await getDocumentMetadata(id);
    expect(start.data.template?.name).toBe('Contract');
    const changed = await changeDocumentTemplate(id, { templateId: inv.id, mapping: { ref: 'contractNo', when: 'startDate' } }, start.etag);
    expect(changed.data.values).toEqual({ ref: 'C-100', when: '2026-01-01' });
    const mismatch = await failure(changeDocumentTemplate(id, { templateId: start.data.template!.id, mapping: { startDate: 'ref' } }, changed.etag));
    expect(mismatch.status).toBe(422);
  });

  it('refuses edits without editMeta', async () => {
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const { etag } = await getDocumentMetadata(id);
    setMockUser('acme', 'bob');
    // bob cannot even see Finance: 404.
    expect((await failure(putDocumentMetadata(id, { values: {} }, etag))).status).toBe(404);
  });
});

describe('tags (T4.03) and links (T4.04)', () => {
  it('suggests existing tags, creates new ones idempotently and sets a document’s tags', async () => {
    expect((await searchTags('q')).items.map((t) => t.name)).toEqual(['q4', 'q3']);
    const paid = (await searchTags('pa')).items[0]!;
    expect(paid.name).toBe('paid');
    const created = await createTag('Audit 2026');
    expect(await createTag('audit 2026')).toEqual(created);
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const { etag } = await getDocumentMetadata(id);
    const res = await putDocumentTags(id, { tagIds: [paid.id, created.id] }, etag);
    expect(res.data.tags.map((t) => t.name)).toEqual(['Audit 2026', 'paid']);
    expect((await failure(putDocumentTags(id, { tagIds: [] }, etag))).status).toBe(412);
    expect((await getMetadataHistory(id)).items[0]).toMatchObject({ action: 'tags.changed' });
  });

  it('finds documents by name, links them both ways and removes a link', async () => {
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const hits = await searchDocumentsByName('receipt');
    expect(hits.items.map((h) => [h.name, h.folderPath])).toEqual([['scan-receipt.png', '/HR']]);
    const link = await createDocumentLink(id, { targetId: hits.items[0]!.id, type: 'related' });
    expect(link).toMatchObject({ type: 'related', direction: 'outgoing', document: { name: 'scan-receipt.png' } });
    expect((await failure(createDocumentLink(id, { targetId: hits.items[0]!.id, type: 'related' }))).status).toBe(409);
    const incoming = await listDocumentLinks(hits.items[0]!.id);
    expect(incoming.items).toMatchObject([{ direction: 'incoming', document: { name: 'INV-4471.pdf' } }]);
    // bob cannot read INV-4471 (Finance), so he does not see the incoming link on the HR receipt.
    setMockUser('acme', 'bob');
    expect((await listDocumentLinks(hits.items[0]!.id)).items).toEqual([]);
    expect((await searchDocumentsByName('INV')).items).toEqual([]);
    setMockUser('acme', 'alice');
    await deleteDocumentLink(id, link.id);
    expect((await listDocumentLinks(id)).items).toEqual([]);
  });
});
