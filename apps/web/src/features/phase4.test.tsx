import { getAcl, getDocumentMetadata, getRootFolder, listFolderChildren, putAcl, putDocumentMetadata, searchPrincipals } from '@dms/api-client';
import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { documentHref } from './viewer/paths';

/** Phase 4 screens on the `phase4` mock seed: Metadata tab (alice) and Admin → Templates (admin). */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase4');
  setMockUser('acme', 'alice');
});

async function docId(path: string[], name: string) {
  let folderId = (await getRootFolder()).id;
  for (const segment of path) folderId = (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === segment)!.id;
  return (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === name)!.id;
}

describe('Metadata tab (T4.41)', () => {
  it('edits fields with inline validation, saves, and lists the change in History', async () => {
    const user = userEvent.setup();
    const id = await docId(['HR'], 'Employee-handbook.pdf');
    renderApp(documentHref(id, { tab: 'metadata' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Metadata' });
    expect(await within(panel).findByText('C-100')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Edit' }));
    const no = within(panel).getByRole('textbox', { name: /Contract no/ });
    await user.clear(no);
    await user.type(no, '200');
    await user.tab();
    expect(no).toHaveAccessibleDescription(/does not match the expected format/);
    await user.clear(no);
    await user.type(no, 'C-200');
    expect(no).not.toHaveAttribute('aria-invalid');
    await user.click(within(panel).getByRole('button', { name: 'Save' }));
    expect(await within(panel).findByText('C-200')).toBeInTheDocument();

    await user.click(within(panel).getByRole('tab', { name: 'History' }));
    const history = await within(panel).findByRole('list', { name: 'Metadata history' });
    expect(within(history).getAllByTestId('history-action')[0]).toHaveTextContent('Fields changed');
    expect(within(history).getAllByTestId('history-actor')[0]).toHaveTextContent('Alice Martin');
    expect(within(history).getAllByTestId('history-change')[0]).toHaveTextContent(/C-100.*C-200/);
  }, 20_000);

  it('opens the conflict dialog on 412 and compares their values with mine', async () => {
    const user = userEvent.setup();
    const id = await docId(['HR'], 'Employee-handbook.pdf');
    renderApp(documentHref(id, { tab: 'metadata' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Metadata' });
    await user.click(await within(panel).findByRole('button', { name: 'Edit' }));
    // Someone else saves meanwhile.
    const { data, etag } = await getDocumentMetadata(id);
    await putDocumentMetadata(id, { values: { ...data.values, counterparty: 'Theirs Ltd' } }, etag);
    const cp = within(panel).getByRole('textbox', { name: 'Counterparty' });
    await user.clear(cp);
    await user.type(cp, 'Mine SA');
    await user.click(within(panel).getByRole('button', { name: 'Save' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Someone else changed this metadata' });
    await user.click(await within(dialog).findByRole('button', { name: 'Compare' }));
    const row = within(dialog).getByTestId('conflict-row-counterparty');
    expect(row).toHaveTextContent('Theirs Ltd');
    expect(row).toHaveTextContent('Mine SA');
    await user.click(within(dialog).getByRole('button', { name: 'Save my values' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(await within(panel).findByText('Mine SA')).toBeInTheDocument();
  }, 20_000);

  it('adds an existing tag from the autocomplete and links another document', async () => {
    const user = userEvent.setup();
    const id = await docId(['Finance', 'Invoices'], 'INV-4471.pdf');
    renderApp(documentHref(id, { tab: 'metadata' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Metadata' });
    await user.type(await within(panel).findByRole('combobox', { name: 'Add tag' }), 'pa');
    await user.click(await screen.findByRole('option', { name: 'paid' }));
    expect(await within(panel).findByRole('button', { name: 'Remove tag paid' })).toBeInTheDocument();
    expect(within(panel).getByRole('combobox', { name: 'Add tag' })).toHaveFocus();
    await user.type(within(panel).getByRole('combobox', { name: 'Add tag' }), 'audit');
    await user.click(await screen.findByRole('option', { name: 'Create tag “audit”' }));
    expect(await within(panel).findByRole('button', { name: 'Remove tag audit' })).toBeInTheDocument();

    await user.click(within(panel).getByRole('button', { name: 'Add link…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Link to another document' });
    await user.type(within(dialog).getByRole('combobox', { name: 'Document' }), 'receipt');
    await user.click(await screen.findByRole('option', { name: /scan-receipt\.png/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add link' }));
    const links = await within(panel).findByRole('list', { name: 'Links' });
    expect(within(links).getByRole('link', { name: 'scan-receipt.png' })).toBeInTheDocument();
  }, 20_000);

  it('hides edit controls without editMeta (bob, Reader on a shared document)', async () => {
    const id = await docId(['HR'], 'Employee-handbook.pdf');
    // alice (hr: Owner) breaks inheritance and makes ivan a Reader of the handbook.
    const ivan = (await searchPrincipals('ivan')).items.find((p) => p.type === 'user')!;
    const acl = await getAcl('document', id);
    await putAcl(
      'document',
      id,
      {
        inherit: false,
        entries: [
          ...acl.data.entries.map((e) => ({ principalType: e.principal.type, principalId: e.principal.id, rights: e.rights })),
          { principalType: 'user', principalId: ivan.id, rights: ['readMeta', 'readContent', 'download'] },
        ],
      },
      acl.etag,
    );
    setMockUser('acme', 'ivan');
    renderApp(documentHref(id, { tab: 'metadata' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Metadata' });
    expect(await within(panel).findByText('C-100')).toBeInTheDocument();
    expect(within(panel).getByTestId('metadata-template')).toHaveTextContent('Contract');
    expect(within(panel).queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('combobox', { name: 'Add tag' })).not.toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Add link…' })).not.toBeInTheDocument();
  });
});

describe('Admin → Templates (T4.42)', () => {
  it('is forbidden without admin.templates', async () => {
    renderApp('/admin/templates');
    expect(await screen.findByRole('heading', { level: 1, name: 'You do not have access' })).toBeInTheDocument();
  });

  it('creates a template with fields, reorders with Alt+↑, previews and saves', async () => {
    const user = userEvent.setup();
    setMockUser('acme', 'admin');
    renderApp('/admin/templates');
    expect(await screen.findByRole('rowheader', { name: /Contract/ })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'New template' }));
    await user.type(await screen.findByRole('textbox', { name: /^Name/ }), 'Invoice');
    expect(screen.getByRole('textbox', { name: /^Key/ })).toHaveValue('invoice');

    const addField = async (label: string, type: string, opts: { required?: boolean; regex?: string } = {}) => {
      await user.click(screen.getByRole('button', { name: 'Add field' }));
      const dialog = await screen.findByRole('dialog', { name: 'New field' });
      await user.type(within(dialog).getByRole('textbox', { name: /^Label/ }), label);
      if (type !== 'Text') {
        await user.click(within(dialog).getByRole('button', { name: /Type/ }));
        await user.click(await screen.findByRole('option', { name: type }));
      }
      if (opts.required) await user.click(within(dialog).getByRole('checkbox', { name: 'Required' }));
      if (opts.regex) await user.type(within(dialog).getByRole('textbox', { name: /Pattern/ }), opts.regex);
      await user.click(within(dialog).getByRole('button', { name: 'Add field' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New field' })).not.toBeInTheDocument());
    };
    await addField('Invoice no', 'Text', { required: true, regex: 'INV-\\d+' });
    await addField('Vendor', 'Text');
    await addField('Date', 'Date', { required: true });
    await addField('Amount', 'Money');

    const list = screen.getByRole('list', { name: 'Fields' });
    const labels = () => within(list).getAllByTestId('field-label').map((e) => e.textContent?.replace(' *', ''));
    expect(labels()).toEqual(['Invoice no', 'Vendor', 'Date', 'Amount']);
    await user.click(within(list).getByRole('button', { name: 'Reorder Amount' }));
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(labels()).toEqual(['Invoice no', 'Vendor', 'Amount', 'Date']);
    expect(within(list).getByRole('button', { name: 'Reorder Amount' })).toHaveFocus();
    expect(screen.getByText('Amount moved to position 3 of 4')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = await screen.findByRole('dialog', { name: 'Preview of “Invoice”' });
    const inputs = within(preview).getAllByRole('textbox').map((e) => e.getAttribute('id') ?? '');
    expect(inputs.some((x) => x.endsWith('-amount'))).toBe(true);
    await user.click(within(preview).getByRole('button', { name: 'Close' }));

    await user.click(screen.getByRole('button', { name: 'Create template' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Template “Invoice”' })).toBeInTheDocument();
    expect(labels()).toEqual(['Invoice no', 'Vendor', 'Amount', 'Date']);
    // Saved fields: type and key are locked (D-21).
    await user.click(screen.getByRole('button', { name: 'Edit Amount' }));
    const dialog = await screen.findByRole('dialog', { name: 'Field “Amount”' });
    expect(within(dialog).getByRole('textbox', { name: /^Key/ })).toBeDisabled();
    expect(within(dialog).getByText('This field is saved')).toBeInTheDocument();
  }, 30_000);
});
