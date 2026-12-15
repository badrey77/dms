import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  createDocumentLink,
  createFormTemplate,
  createTag,
  deleteDocumentLink,
  fieldKeyOfPath,
  getMetadataHistory,
  getRootFolder,
  isValidKey,
  keyFromLabel,
  listDocumentLinks,
  listFolderChildren,
  listTemplateSummaries,
  loadMetadata,
  loadTemplate,
  putDocumentMetadata,
  putDocumentTags,
  saveTemplate,
  searchDocumentsByName,
  searchTags,
  switchDocumentTemplate,
  type FormTemplate,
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
  field('invoice_no', 'Invoice no', 'text', { required: true, validation: { regex: 'INV-\\d+' } }),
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

/** The editor's definition of a loaded template (what `saveTemplate` receives). */
const defOf = (t: FormTemplate, fields: TemplateFieldInput[] = t.fields) => ({ name: t.name, description: t.description, status: t.status, fields });

describe('helpers', () => {
  it('maps 422 errors to field keys (CORE `field`, else the path)', () => {
    const keys = ['invoice_no', 'amount'];
    expect(fieldKeyOfPath('values.invoice_no', keys)).toBe('invoice_no');
    expect(fieldKeyOfPath('anything', keys, 'amount')).toBe('amount');
    expect(fieldKeyOfPath('/values/amount', keys)).toBe('amount');
    expect(fieldKeyOfPath('values[amount]', keys)).toBe('amount');
    expect(fieldKeyOfPath('values.amount.amount', keys)).toBe('amount');
    expect(fieldKeyOfPath('values.other', keys)).toBeNull();
    expect(fieldKeyOfPath('', keys)).toBeNull();
  });

  it('derives keys from labels the way CORE does', () => {
    expect(keyFromLabel('Invoice no')).toBe('invoice_no');
    expect(keyFromLabel('Montant TTC (€)')).toBe('montant_ttc');
    expect(keyFromLabel('Date')).toBe('date');
    expect(keyFromLabel('Type')).toBe('type_field');
    expect(isValidKey('invoice_no')).toBe(true);
    expect(isValidKey('invoiceNo')).toBe(false);
    expect(isValidKey('in voice')).toBe(false);
  });
});

describe('templates (T4.01)', () => {
  it('lists, creates (admin.templates only) and reads a template with its ETag', async () => {
    expect((await listTemplateSummaries()).items.map((t) => t.name)).toEqual(['Contract']);
    const denied = await failure(createFormTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    expect(denied.status).toBe(403);

    const created = await asAdmin(() => createFormTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    expect(created.etag).toBe('W/"1"');
    expect(created.data.fields.map((f) => [f.key, f.sortOrder])).toEqual([
      ['invoice_no', 0],
      ['vendor', 1],
      ['amount', 2],
      ['date', 3],
    ]);
    const read = await loadTemplate(created.data.id);
    expect(read.data.name).toBe('Invoice');

    const dup = await asAdmin(() => failure(createFormTemplate({ key: 'invoice', name: 'Invoice 2', description: null, fields: [] })));
    expect(dup.status).toBe(409);
    expect(dup.code).toBe('NAME_CONFLICT');
  });

  it('validates field definitions (400 per field path)', async () => {
    const e = await asAdmin(() =>
      failure(
        createFormTemplate({ key: 'x', name: 'X', description: null, fields: [field('a', '', 'text'), field('b', 'B', 'text', { validation: { regex: '(' } })] }),
      ),
    );
    expect(e.status).toBe(400);
    expect((e.problem.errors as Array<{ path: string }>).map((x) => x.path)).toEqual(['fields.0.label', 'fields.1.validation.regex']);
  });

  it('saves additive changes with the per-field operations and If-Match; refuses breaking ones once in use (D-21)', async () => {
    const { data: t, etag } = await asAdmin(() => createFormTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    const fields: TemplateFieldInput[] = t.fields.map((f) => ({ ...f }));
    // Reorder + relabel + a new field: fine.
    const reordered = [fields[0]!, fields[1]!, fields[3]!, { ...fields[2]!, label: 'Total' }, field('paid', 'Paid', 'boolean')];
    const ok = await asAdmin(() => saveTemplate(t, etag, defOf(t, reordered)));
    expect(ok.data.fields.map((f) => f.key)).toEqual(['invoice_no', 'vendor', 'date', 'amount', 'paid']);
    expect(ok.data.fields[3]!.label).toBe('Total');
    expect(ok.etag).not.toBe(etag);

    const stale = await asAdmin(() => failure(saveTemplate(t, etag, defOf(t, reordered.map((f) => ({ ...f, label: `${f.label}!` }))))));
    expect(stale.status).toBe(412);

    // Put a value in "vendor", then its type is frozen (409).
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const m = await loadMetadata(id);
    const withT = await switchDocumentTemplate(id, { templateId: t.id, mapping: {}, fromKeys: [] }, m.etag);
    await putDocumentMetadata(id, { values: { invoice_no: 'INV-1', date: '2026-11-02', vendor: 'ACME' } }, withT.etag);
    const fresh = await loadTemplate(t.id);
    expect(fresh.data.fields.find((f) => f.key === 'vendor')?.inUse).toBe(true);
    const typeChange = fresh.data.fields.map((f) => (f.key === 'vendor' ? { ...f, type: 'number' as const } : f));
    const breaking = await asAdmin(() => failure(saveTemplate(fresh.data, fresh.etag, defOf(fresh.data, typeChange))));
    expect(breaking.status).toBe(409);
    // Retiring it is fine.
    const retired = await asAdmin(() => saveTemplate(fresh.data, fresh.etag, defOf(fresh.data, fresh.data.fields.map((f) => (f.key === 'vendor' ? { ...f, retired: true } : f)))));
    expect(retired.data.fields.find((f) => f.key === 'vendor')?.retired).toBe(true);
  });
});

describe('document metadata (T4.02, T4.05)', () => {
  it('sets a template, validates values (422 METADATA_INVALID per field), saves with If-Match (412 when stale) and records history', async () => {
    const { data: t } = await asAdmin(() => createFormTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: invoiceFields() }));
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const start = await loadMetadata(id);
    expect(start.data.template).toBeNull();
    expect(start.etag).toMatch(/^W\/"\d+"$/);

    const withTemplate = await switchDocumentTemplate(id, { templateId: t.id, mapping: {}, fromKeys: [] }, start.etag);
    expect(withTemplate.data.template?.name).toBe('Invoice');
    expect(withTemplate.data.template?.fields.map((f) => f.key)).toEqual(['invoice_no', 'vendor', 'amount', 'date']);
    expect(withTemplate.etag).not.toBe(start.etag);

    const bad = await failure(putDocumentMetadata(id, { values: { invoice_no: '4471', amount: { amount: '12a', currency: 'EUR' } } }, withTemplate.etag));
    expect(bad.status).toBe(422);
    expect(bad.code).toBe('METADATA_INVALID');
    const errs = bad.problem.errors as Array<{ path: string; field: string }>;
    expect(errs.map((e) => e.field).sort()).toEqual(['amount', 'date', 'invoice_no']);
    expect(errs.every((e) => e.path === `values.${e.field}`)).toBe(true);

    const saved = await putDocumentMetadata(id, { values: { invoice_no: 'INV-4471', date: '2026-11-02', amount: { amount: '1240.00', currency: 'EUR' } } }, withTemplate.etag);
    expect(saved.data.values).toMatchObject({ invoice_no: 'INV-4471', amount: { amount: '1240.00', currency: 'EUR' } });

    const stale = await failure(putDocumentMetadata(id, { values: { invoice_no: 'INV-1', date: '2026-11-02' } }, withTemplate.etag));
    expect(stale.status).toBe(412);
    expect(stale.code).toBe('VERSION_CONFLICT');
    const missing = await failure(putDocumentMetadata(id, { values: {} }, null));
    expect(missing.status).toBe(428);

    const history = await getMetadataHistory(id);
    expect(history.items.map((h) => h.action)).toEqual(['document.metadata_updated', 'document.template_changed']);
    expect(history.items[0]!.actor?.displayName).toBe('Alice Martin');
    expect(history.items[0]!.changes.find((c) => c.field === 'invoice_no')).toMatchObject({ label: 'Invoice no', before: null, after: 'INV-4471' });
    expect(history.items[0]!.changes.find((c) => c.field === 'amount')).toMatchObject({ type: 'money', after: { amount: '1240', currency: 'EUR' } });
  });

  it('moves mapped values when the template changes and drops the others', async () => {
    const id = await findDoc(['HR'], 'Employee-handbook.pdf');
    const { data: inv } = await asAdmin(() =>
      createFormTemplate({ key: 'invoice', name: 'Invoice', description: null, fields: [field('ref', 'Reference', 'text'), field('when', 'When', 'date')] }),
    );
    const start = await loadMetadata(id);
    expect(start.data.template?.name).toBe('Contract');
    const fromKeys = start.data.template!.fields.map((f) => f.key);
    const changed = await switchDocumentTemplate(id, { templateId: inv.id, mapping: { ref: 'contract_no', when: 'start_date' }, fromKeys }, start.etag);
    expect(changed.data.values).toEqual({ ref: 'C-100', when: '2026-01-01' });
  });

  it('refuses edits without editMeta', async () => {
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const { etag } = await loadMetadata(id);
    setMockUser('acme', 'bob');
    // bob cannot even see Finance: 404.
    expect((await failure(putDocumentMetadata(id, { values: {} }, etag))).status).toBe(404);
  });
});

describe('tags (T4.03) and links (T4.04)', () => {
  it('suggests existing tags, creates new ones idempotently and sets a document’s tags by name', async () => {
    expect((await searchTags('q')).items.map((t) => t.name)).toEqual(['q3', 'q4']);
    expect((await searchTags('pa')).items[0]!.name).toBe('paid');
    const created = await createTag({ name: 'Audit 2026' });
    expect(await createTag({ name: 'audit 2026' })).toEqual(created);
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    expect((await putDocumentTags(id, ['PAID', 'Audit 2026', 'new-one'])).map((t) => t.name)).toEqual(['Audit 2026', 'new-one', 'paid']);
    expect((await getMetadataHistory(id)).items[0]).toMatchObject({ action: 'document.tags_changed', changes: [{ field: 'tags', after: ['Audit 2026', 'new-one', 'paid'] }] });
  });

  it('finds documents by name, links them both ways and removes a link', async () => {
    const id = await findDoc(['Finance', 'Invoices'], 'INV-4471.pdf');
    const hits = await searchDocumentsByName('receipt');
    expect(hits.items.map((h) => [h.name, h.folderPath])).toEqual([['scan-receipt.png', '/HR']]);
    const link = await createDocumentLink(id, { targetId: hits.items[0]!.id, type: 'related' });
    expect(link).toMatchObject({ type: 'related', direction: 'outgoing', document: { name: 'scan-receipt.png' } });
    expect((await failure(createDocumentLink(hits.items[0]!.id, { targetId: id, type: 'related' }))).status).toBe(409);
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
