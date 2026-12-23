import { approveDisposition, createDisposition, getDisposition, isApiError, listDispositions, listRetentionDue, listAuditEvents } from '@dms/api-client';
import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';

/** Phase 15 screens on the acme mock tenant (`dms.mock.sample=phase15`, clock 8 years ahead): retention due S20, dispositions S21, the disposed stub, audit explorer A8. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase15');
});

async function proposeAll() {
  setMockUser('acme', 'rita');
  const due = await listRetentionDue({ limit: 200 });
  const ids = due.items.filter((r) => !r.held).map((r) => r.documentId);
  return createDisposition({ documentIds: ids });
}

describe('navigation', () => {
  it('gates the entries by permission', async () => {
    setMockUser('acme', 'audrey');
    const first = renderApp('/');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav).findByRole('link', { name: 'Audit' })).toHaveAttribute('href', '/admin/audit');
    expect(within(nav).queryByRole('link', { name: 'Retention due' })).toBeNull();
    first.unmount();
    setMockUser('acme', 'rita');
    renderApp('/');
    const nav2 = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav2).findByRole('link', { name: 'Retention due' })).toHaveAttribute('href', '/records/due');
    expect(within(nav2).getByRole('link', { name: 'Disposition' })).toHaveAttribute('href', '/records/dispositions');
    expect(within(nav2).queryByRole('link', { name: 'Audit' })).toBeNull();
  });
});

describe('Retention due (T15.40)', () => {
  it('lists the held invoice with its exclusion reason and filters by state', async () => {
    setMockUser('acme', 'rita');
    const user = userEvent.setup();
    renderApp('/records/due');
    const totals = await screen.findByTestId('due-totals');
    await waitFor(() => expect(totals).toHaveTextContent(/\d+ due, \d+ eligible, 1 under legal hold/));
    expect(await screen.findByText('Under legal hold: Case 2026-17')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Show/ }));
    await user.click(await screen.findByRole('option', { name: 'Eligible' }));
    await waitFor(() => expect(screen.queryByText('Under legal hold: Case 2026-17')).toBeNull());
  });

  it('creates a batch from "all eligible" and lists the skipped documents; the dry run reports the exclusions', async () => {
    setMockUser('acme', 'rita');
    const user = userEvent.setup();
    renderApp('/records/due');
    await user.click(await screen.findByRole('button', { name: 'Create batch from all eligible' }));
    const banner = await screen.findByText(/waiting for approval/);
    expect(banner).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open batch DB-/ })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Run sweep (dry run)' }));
    const dialog = await screen.findByRole('dialog', { name: /Retention sweep/ });
    await user.click(within(dialog).getByRole('button', { name: 'Run the dry run' }));
    const result = await within(dialog).findByTestId('sweep-result');
    expect(result).toHaveTextContent('1 under legal hold');
    expect(within(result).getByText(/Under legal hold: Case 2026-17/)).toBeInTheDocument();
  });

  it('a user without records.manage gets the 403 page', async () => {
    setMockUser('acme', 'alice');
    renderApp('/records/due');
    expect(await screen.findByRole('heading', { name: /permission|access|403/i })).toBeInTheDocument();
  });
});

describe('Disposition approval (T15.40, S21)', () => {
  it('Approve needs the typed code; a wrong confirmation is a 422 from the server; the batch runs to done', async () => {
    const batch = await proposeAll();
    expect(batch.status).toBe('pending_approval');
    await expect(approveDisposition(batch.id, { confirm: 'nope' })).rejects.toSatisfy((e) => isApiError(e) && e.status === 422 && e.code === 'CONFIRMATION_MISMATCH');
    const user = userEvent.setup();
    renderApp(`/records/dispositions/${batch.id}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog', { name: `Approve batch ${batch.code}` });
    const confirm = within(dialog).getByRole('button', { name: 'Approve and destroy' });
    expect(confirm).toBeDisabled();
    const field = within(dialog).getByRole('textbox', { name: `Type ${batch.code} to confirm` });
    await user.type(field, batch.code.slice(0, -1));
    expect(confirm).toBeDisabled();
    await user.type(field, batch.code.slice(-1).toLowerCase());
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(await screen.findByText(`Batch ${batch.code} approved`)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('batch-status')).toHaveTextContent('Done'), { timeout: 10_000 });
    expect(screen.getByTestId('batch-log')).toHaveTextContent('Approved');
    expect((await getDisposition(batch.id)).counts.done).toBe(batch.itemCount);
  }, 20_000);

  it('Reject requires a reason', async () => {
    const batch = await proposeAll();
    const user = userEvent.setup();
    renderApp(`/records/dispositions/${batch.id}`);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog', { name: `Reject batch ${batch.code}` });
    await user.click(within(dialog).getByRole('button', { name: 'Reject batch' }));
    expect(await within(dialog).findByText('Enter a reason.')).toBeInTheDocument();
    await user.type(within(dialog).getByRole('textbox', { name: /Reason/ }), 'Audit still open');
    await user.click(within(dialog).getByRole('button', { name: 'Reject batch' }));
    expect(await screen.findByText(`Batch ${batch.code} rejected`)).toBeInTheDocument();
    expect((await listDispositions({})).items.find((b) => b.id === batch.id)?.status).toBe('rejected');
  });
});

describe('Disposed document', () => {
  it('shows the stub, the certificate and disabled actions with the DISPOSED reason', async () => {
    const batch = await proposeAll();
    await approveDisposition(batch.id, { confirm: batch.code });
    await getDisposition(batch.id);
    const done = await getDisposition(batch.id);
    expect(done.status).toBe('done');
    const item = done.items[0]!;
    const user = userEvent.setup();
    renderApp(`/documents/${item.documentId}`);
    const stub = await screen.findByTestId('disposed-stub');
    expect(within(stub).getByTestId('stub-batch')).toHaveTextContent(batch.code);
    expect(within(stub).getByRole('button', { name: 'Certificate of destruction' })).toBeEnabled();
    expect(screen.getByTestId('records-reason')).toHaveTextContent('Disposed: content destroyed');
    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    const del = await screen.findByRole('menuitem', { name: /^Delete/ });
    expect(del).toHaveAttribute('aria-disabled', 'true');
  }, 20_000);
});

describe('Audit explorer (T15.41)', () => {
  it('filters by action prefix, exports to CSV and verifies the chain', async () => {
    setMockUser('acme', 'audrey');
    const user = userEvent.setup();
    renderApp('/admin/audit');
    await waitFor(() => expect(screen.getByTestId('audit-loaded')).toHaveTextContent('200 events loaded'));
    await user.type(screen.getByRole('textbox', { name: /^Action/ }), 'document.viewed');
    await user.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(screen.getByTestId('audit-loaded')).not.toHaveTextContent('200 events loaded'));
    await user.click(screen.getByRole('button', { name: 'Export CSV' }));
    const status = await screen.findByTestId('export-status');
    expect(await within(status).findByRole('button', { name: 'Download CSV' }, { timeout: 8000 })).toBeEnabled();
    expect(status).toHaveTextContent(/Export ready: \d+ rows/);
    await user.click(screen.getByRole('button', { name: 'Verify chain' }));
    expect(await screen.findByTestId('verify-result')).toHaveTextContent(/\d+ events checked/);
    expect((await listAuditEvents({ action: 'document.viewed', limit: 5 })).items.every((e) => e.action === 'document.viewed')).toBe(true);
  }, 20_000);

  it('a user without audit.read gets the 403 page', async () => {
    setMockUser('acme', 'alice');
    renderApp('/admin/audit');
    expect(await screen.findByRole('heading', { name: /permission|access|403/i })).toBeInTheDocument();
  });
});
