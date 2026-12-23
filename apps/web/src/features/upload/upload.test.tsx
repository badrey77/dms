import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../test/renderApp';

function fileInput(dialog: HTMLElement): HTMLInputElement {
  // RAC FileTrigger renders a visually hidden <input type="file"> next to its button.
  const input = dialog.ownerDocument.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) throw new Error('file input missing');
  return input;
}

const pdf = (name: string) => new File(['%PDF-1.7 mock'], name, { type: 'application/pdf' });
const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71])], name, { type: 'image/png' });

describe('upload dialog (T1.42)', () => {
  it('uploads several files into the current folder; rows appear "Processing", then become active', async () => {
    // Stages of 300 ms, and the jobs wait before "file" until the test lets them go: the "Processing" rows are observed without
    // racing the mock clock (under full parallelism a poll could land after the document was already active).
    localStorage.setItem('dms.mock.stageMs', '300');
    localStorage.setItem('dms.mock.holdStage', 'file');
    const user = userEvent.setup();
    renderApp('/browse');
    await screen.findByRole('heading', { name: 'This folder is empty' });

    await user.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog', { name: 'Upload to Acme Corp' });
    await user.upload(fileInput(dialog), [pdf('invoice-acme.pdf'), png('scan-receipt.png')]);
    const selected = within(dialog).getByRole('list', { name: 'Selected files' });
    expect(within(selected).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('invoice-acme.pdf'),
      expect.stringContaining('scan-receipt.png'),
    ]);
    await user.click(within(dialog).getByRole('button', { name: 'Upload 2 files' }));

    // Per-file progress, then job polling.
    const progress = await within(dialog).findAllByRole('progressbar');
    expect(progress.map((p) => p.getAttribute('aria-label') ?? p.textContent)).toHaveLength(2);

    // The grid (behind the modal, so aria-hidden for now) shows the new documents with a text "Processing" badge…
    const grid = await screen.findByRole('grid', { name: 'Contents of Acme Corp', hidden: true }, { timeout: 8000 });
    await waitFor(() => expect(within(grid).getAllByText('Processing').length).toBeGreaterThan(0), { timeout: 8000 });
    localStorage.removeItem('dms.mock.holdStage');

    // …and the dialog reports both done.
    expect(await within(dialog).findByText('Finished: 2 added, 0 failed.', undefined, { timeout: 12000 })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));

    // Polling turns the rows active: no badge, thumbnails.
    await waitFor(() => expect(within(grid).queryAllByText('Processing')).toHaveLength(0), { timeout: 5000 });
    expect(within(screen.getByRole('grid', { name: 'Contents of Acme Corp' })).getAllByRole('rowheader').map((c) => c.textContent)).toEqual([
      'invoice-acme.pdf',
      'scan-receipt.png',
    ]);
    expect(within(grid).getAllByTestId('row-thumbnail')).toHaveLength(2);
  }, 30_000);

  it('shows "Failed: malware detected" for an infected file and adds no document', async () => {
    const user = userEvent.setup();
    renderApp('/browse');
    await screen.findByRole('heading', { name: 'This folder is empty' });
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog', { name: 'Upload to Acme Corp' });
    await user.upload(fileInput(dialog), [pdf('eicar.pdf')]);
    await user.click(within(dialog).getByRole('button', { name: 'Upload 1 file' }));
    expect(await within(dialog).findByText('Failed: malware detected (quarantined)')).toBeInTheDocument();
    expect(within(dialog).getByText('Finished: 0 added, 1 failed.')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.getByRole('heading', { name: 'This folder is empty' })).toBeInTheDocument();
  });

  it('is keyboard operable: choose, remove a file, cancel', async () => {
    const user = userEvent.setup();
    renderApp('/browse');
    await screen.findByRole('heading', { name: 'This folder is empty' });
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog', { name: 'Upload to Acme Corp' });
    expect(within(dialog).getByRole('button', { name: 'Upload 0 files' })).toBeDisabled();
    await user.upload(fileInput(dialog), [pdf('a.pdf'), pdf('b.pdf')]);
    within(dialog).getByRole('button', { name: 'Remove a.pdf' }).focus();
    await user.keyboard('{Enter}');
    expect(within(dialog).getByRole('button', { name: 'Upload 1 file' })).toBeEnabled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
