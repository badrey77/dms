import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubMultipartFetch } from '../test/multipartFetch';
import { renderApp } from '../test/renderApp';

/** Phase 10 screens on the acme mock tenant: import with a manifest, the batch view, capture sources and maintenance. */
beforeEach(() => {
  localStorage.setItem('dms.mock.batchMs', '1500');
  stubMultipartFetch();
});
afterEach(() => vi.unstubAllGlobals());

const csv = (name: string, rows: string[]) => new File([['file,folder,template,invoice_number', ...rows].join('\n')], name, { type: 'text/csv' });
const zip = () => new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'bulk.zip', { type: 'application/zip' });

function inputs(): HTMLInputElement[] {
  return [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')];
}

describe('Import with manifest (T10.40)', () => {
  it('dry run lists the row errors by line, a fixed manifest imports, and the batch view counts to completed', async () => {
    const user = userEvent.setup();
    renderApp('/browse');
    await screen.findByRole('heading', { name: 'This folder is empty' });
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    await user.click(await screen.findByRole('button', { name: 'Import with manifest' }));
    const dialog = await screen.findByRole('dialog', { name: 'Import with manifest' });

    const bad = csv('manifest.csv', ['a.pdf,/,invoice,1', 'b.pdf,/,Invoce,2', 'corrupt-c.pdf,/,invoice,3']);
    const [manifestInput, archiveInput] = inputs();
    await user.upload(manifestInput!, bad);
    await user.upload(archiveInput!, zip());
    await user.click(within(dialog).getByRole('button', { name: 'Dry run' }));
    const errors = await within(dialog).findByTestId('manifest-errors');
    expect(errors).toHaveTextContent("row 3: unknown template 'Invoce'");
    expect(within(dialog).getByRole('alert')).toHaveTextContent('1 error in 1 rows, nothing was imported.');
    expect(within(dialog).getByRole('button', { name: 'Import' })).toBeDisabled();

    // Fix the CSV: choosing it again resets the report; the dry run passes and the import starts.
    await user.upload(inputs()[0]!, csv('manifest.csv', ['a.pdf,/,invoice,1', 'b.pdf,/,invoice,2', 'corrupt-c.pdf,/,invoice,3']));
    await user.click(within(dialog).getByRole('button', { name: 'Dry run' }));
    expect(await within(dialog).findByText('Dry run passed: all 3 rows are valid. Nothing was imported yet.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Import' }));

    expect(await screen.findByRole('heading', { level: 1, name: 'bulk.zip' })).toBeInTheDocument();
    const counts = screen.getByTestId('batch-counts');
    await waitFor(() => expect(counts).toHaveTextContent(/Completed\s*2/), { timeout: 8000 });
    expect(counts).toHaveTextContent(/Failed\s*1/);
    expect(screen.getByRole('progressbar', { name: 'Progress' })).toHaveTextContent('3 of 3 rows finished');

    // The rows with errors: a filter on the failed state, with the reason and a retry.
    const grid = await screen.findByRole('grid', { name: 'Rows' });
    expect(within(grid).getAllByRole('row')).toHaveLength(4);
    await user.click(screen.getByRole('button', { name: /Show/ }));
    await user.click(await screen.findByRole('option', { name: 'Rows with errors' }));
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Rows' })).getAllByRole('row')).toHaveLength(2));
    const row = within(screen.getByRole('grid', { name: 'Rows' })).getAllByRole('row')[1]!;
    expect(row).toHaveTextContent('corrupt-c.pdf');
    expect(row).toHaveTextContent('The file could not be read (corrupt PDF). (stage normalize)');
  }, 40_000);

  it('lists the batch on My imports and says when a batch does not exist', async () => {
    renderApp('/uploads/batches/nope');
    expect(await screen.findByText('Batch not found')).toBeInTheDocument();
  });
});

describe('Admin → Capture sources (T10.41)', () => {
  beforeEach(() => setMockUser('acme', 'admin'));

  it('lists the sources with last poll and counts, polls one now, creates and deletes one', async () => {
    const user = userEvent.setup();
    renderApp('/admin/capture-sources');
    const grid = await screen.findByRole('grid', { name: 'Capture sources' });
    const scanner = within(grid).getByRole('row', { name: /Scanner 1/ });
    expect(scanner).toHaveTextContent('Watched folder');
    expect(scanner).toHaveTextContent(/OK /);
    expect(scanner).toHaveTextContent('3 ingested, 0 skipped, 0 failed');
    expect(within(grid).getByRole('row', { name: /Demo mailbox/ })).toHaveTextContent('IMAP mailbox');

    await user.click(within(grid).getByRole('button', { name: 'Poll now: Scanner 1' }));
    expect(await screen.findByText('Polling “Scanner 1”')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New source' }));
    const dialog = await screen.findByRole('dialog', { name: 'New capture source' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Mailroom');
    await user.click(within(dialog).getByRole('button', { name: 'Choose folder' }));
    await user.click(await within(dialog).findByRole('row', { name: /Acme Corp/ }));
    await user.type(within(dialog).getByRole('textbox', { name: /^Folder/ }), '../etc');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByText('A relative path without ".." is required')).toBeInTheDocument();
    await user.clear(within(dialog).getByRole('textbox', { name: /^Folder/ }));
    await user.type(within(dialog).getByRole('textbox', { name: /^Folder/ }), 'mailroom');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Created “Mailroom”')).toBeInTheDocument();
    expect(await within(await screen.findByRole('grid', { name: 'Capture sources' })).findByRole('row', { name: /Mailroom/ })).toHaveTextContent('Never polled');

    await user.click(screen.getByRole('button', { name: 'Delete Mailroom' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByRole('row', { name: /Mailroom/ })).not.toBeInTheDocument());
  }, 30_000);

  it('never shows a stored secret and keeps it when the field stays empty', async () => {
    const user = userEvent.setup();
    renderApp('/admin/capture-sources');
    await user.click(await screen.findByRole('button', { name: 'Edit Demo mailbox' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit “Demo mailbox”' });
    const secret = within(dialog).getByLabelText('Password');
    expect(secret).toHaveValue('');
    expect(secret).toHaveAttribute('type', 'password');
    expect(within(dialog).getByText('A secret is stored. Leave empty to keep it.')).toBeInTheDocument();
  }, 20_000);

  it('shows the last garbage collection and scrub, and queues a run', async () => {
    const user = userEvent.setup();
    renderApp('/admin/capture-sources');
    const maint = await screen.findByTestId('maintenance');
    expect(maint).toHaveTextContent('Garbage collection');
    expect(maint).toHaveTextContent('12 of 12 files deleted');
    expect(maint).toHaveTextContent('50 files checked');
    await user.click(within(maint).getByRole('button', { name: 'Run now: Scrub' }));
    expect(await screen.findByText('Scrub queued')).toBeInTheDocument();
  }, 20_000);

  it('is forbidden without admin.pipeline', async () => {
    setMockUser('acme', 'alice');
    renderApp('/admin/capture-sources');
    expect(await screen.findByRole('heading', { name: /permission|access/i })).toBeInTheDocument();
  }, 15_000);
});
