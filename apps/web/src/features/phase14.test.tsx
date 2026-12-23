import {
  assignRetentionSchedule,
  createLegalHold,
  createRetentionSchedule,
  deleteDocument,
  listDocuments,
  listTemplateSummaries,
  getRootFolder,
  listFolderChildren,
  isApiError,
} from '@dms/api-client';
import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';

/** Phase 14 screens on the acme mock tenant (`dms.mock.sample=phase14`): retention A7, records tab S23, legal holds S22, disabled actions with reasons. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase14');
});

async function docId(name: string) {
  const page = await listDocuments({ q: name, limit: 5 });
  const hit = page.items.find((d) => d.name.startsWith(name));
  if (!hit) throw new Error(`no ${name}`);
  return hit;
}

describe('navigation', () => {
  it('shows the Records section with the permissions only', async () => {
    setMockUser('acme', 'rita');
    const first = renderApp('/');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav).findByRole('link', { name: 'Retention' })).toHaveAttribute('href', '/admin/retention');
    expect(within(nav).getByRole('link', { name: 'Legal holds' })).toHaveAttribute('href', '/records/legal-holds');
    first.unmount();
    setMockUser('acme', 'alice');
    renderApp('/');
    const nav2 = await screen.findByRole('navigation', { name: 'Main' });
    await within(nav2).findByRole('link', { name: 'Trash' });
    expect(within(nav2).queryByRole('link', { name: 'Retention' })).toBeNull();
    expect(within(nav2).queryByRole('link', { name: 'Legal holds' })).toBeNull();
  });
});

describe('Admin retention (T14.40)', () => {
  it('creates INV-7Y and previews the impact before assigning it to the Invoice template', async () => {
    setMockUser('acme', 'rita');
    const user = userEvent.setup();
    renderApp('/admin/retention');
    await user.click(await screen.findByRole('button', { name: 'New schedule' }));
    const dialog = await screen.findByRole('dialog', { name: 'New retention schedule' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Code/ }), 'INV-7Y');
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Invoices, 7 years');
    await user.click(within(dialog).getByRole('button', { name: 'Create schedule' }));
    expect(await screen.findByText('Schedule INV-7Y created')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Assign INV-7Y' }));
    const assign = await screen.findByRole('dialog', { name: 'Assign INV-7Y' });
    await user.click(await within(assign).findByRole('button', { name: /Choose a template/ }));
    await user.click(await screen.findByRole('option', { name: 'Invoice' }));
    const impact = await within(assign).findByTestId('impact-affected');
    expect(impact).toHaveTextContent(/Affects about \d+ documents/);
    await user.click(within(assign).getByRole('button', { name: 'Assign' }));
    expect(await screen.findByText(/INV-7Y assigned to Invoice/)).toBeInTheDocument();
  });

  it('a user without records.manage gets the 403 page', async () => {
    setMockUser('acme', 'alice');
    renderApp('/admin/retention');
    expect(await screen.findByRole('heading', { name: /permission|access|403/i })).toBeInTheDocument();
  });
});

describe('Records tab and disabled actions (T14.41)', () => {
  it('shows the due date, declares a record and disables Check out with the reason', async () => {
    setMockUser('acme', 'rita');
    const tpl = (await listTemplateSummaries()).items.find((x) => x.name === 'Invoice')!;
    const s = await createRetentionSchedule({ code: 'T-7Y', name: 'Seven years', trigger: 'created', action: 'destroy', approvalRequired: true, periodParts: { years: 7, months: 0, days: 0 } });
    await assignRetentionSchedule(s.id, { targetType: 'template', targetId: tpl.id });
    const doc = await docId('INV-5002');
    const user = userEvent.setup();
    renderApp(`/documents/${doc.id}?tab=records`);
    const tab = await screen.findByTestId('records-tab');
    expect(await within(tab).findByText('T-7Y')).toBeInTheDocument();
    expect(within(tab).getByTestId('records-due')).toHaveTextContent('2033');
    await user.click(within(tab).getByRole('button', { name: 'Declare record' }));
    const dialog = await screen.findByRole('dialog', { name: /Declare .* a record/ });
    expect(within(dialog).getByText('This is permanent')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Declare record' }));
    const reason = await screen.findByTestId('records-reason');
    expect(reason).toHaveTextContent('Record: content frozen');
    const checkOut = screen.getByRole('button', { name: 'Check out' });
    expect(checkOut).toBeDisabled();
    expect(checkOut).toHaveAccessibleDescription(/Record: content frozen/);
    await waitFor(() => expect(within(screen.getByTestId('records-tab')).getByText('Record')).toBeInTheDocument());
  });

  it('a held document shows the pill and a disabled Delete with the hold name; the API answers 409', async () => {
    setMockUser('acme', 'rita');
    const root = await getRootFolder();
    const finance = (await listFolderChildren(root.id, { limit: 50 })).items.find((i) => i.name === 'Finance')!;
    const invoices = (await listFolderChildren(finance.id, { limit: 50 })).items.find((i) => i.name === 'Invoices 2026')!;
    const hold = await createLegalHold({ name: 'Case 2026-17', scope: { folders: [{ id: invoices.id, recursive: true }] } });
    expect(hold.itemCount).toBeGreaterThan(5);
    setMockUser('acme', 'alice');
    const doc = await docId('INV-5004');
    await expect(deleteDocument(doc.id)).rejects.toSatisfy((e) => isApiError(e) && e.status === 409 && e.code === 'LEGAL_HOLD_ACTIVE');
    const user = userEvent.setup();
    renderApp(`/documents/${doc.id}`);
    await user.click(await screen.findByRole('button', { name: 'More actions' }));
    const item = await screen.findByRole('menuitem', { name: /^Delete/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(within(item).getByTestId('delete-reason')).toHaveTextContent('Under legal hold: Case 2026-17');
    expect(screen.getByTestId('records-reason')).toHaveTextContent('Under legal hold: Case 2026-17');
  });
});

describe('Legal holds (T14.42)', () => {
  it('creates a hold on a folder, lists the held count, then releases it with a reason', async () => {
    setMockUser('acme', 'rita');
    const user = userEvent.setup();
    renderApp('/records/legal-holds');
    expect(await screen.findByText('Audit 2025')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New legal hold' }));
    const dialog = await screen.findByRole('dialog', { name: 'New legal hold' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Case 2026-17');
    const financeRow = await within(dialog).findByRole('row', { name: /Finance/ });
    financeRow.focus();
    await user.keyboard('{ArrowRight}');
    await user.click(await within(dialog).findByRole('row', { name: /Invoices 2026/ }));
    expect(within(dialog).getByRole('list', { name: 'Folders' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Create hold' }));
    expect(await screen.findByText(/Legal hold “Case 2026-17” created: \d+ documents held/)).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Release Case 2026-17' }));
    const release = await screen.findByRole('dialog', { name: /Release/ });
    await user.click(within(release).getByRole('button', { name: 'Release' }));
    expect(await within(release).findByText('A reason is required.')).toBeInTheDocument();
    await user.type(within(release).getByRole('textbox', { name: /Reason for the release/ }), 'Case closed');
    await user.click(within(release).getByRole('button', { name: 'Release' }));
    expect(await screen.findByText(/Legal hold “Case 2026-17” released/)).toBeInTheDocument();
  });
});

describe('stale screens', () => {
  it('a 409 RECORD_FROZEN from the server shows the translated message', async () => {
    localStorage.setItem('dms.mock.records.force409', 'RECORD_FROZEN');
    setMockUser('acme', 'alice');
    const doc = await docId('INV-5006');
    const user = userEvent.setup();
    renderApp(`/documents/${doc.id}`);
    await user.click(await screen.findByRole('button', { name: 'Check out' }));
    expect(await screen.findByText('Record: content frozen', { selector: '[role="alert"] *, [role="status"] *, div, p, span' })).toBeInTheDocument();
  });
});
