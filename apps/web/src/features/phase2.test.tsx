import { problem, setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from 'msw';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { server } from '../test/setup';
import { markAccountDisabled } from './auth/accountState';
import { jobStatusText } from './upload/MyUploadsPage';

/** Phase 2 seed: Finance (finance group: Owner) and HR (hr group: Owner); root "everyone: Viewer, admins: Owner". */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase2');
  markAccountDisabled(false);
});

const as = (username: string) => setMockUser('acme', username);
type User = ReturnType<typeof userEvent.setup>;

async function openRow(user: User, folder: string, name: string) {
  const grid = await screen.findByRole('grid', { name: `Contents of ${folder}` });
  await user.dblClick(await within(grid).findByRole('rowheader', { name }));
  await screen.findByRole('heading', { level: 1, name });
}

async function openPermissionsOf(user: User, name: string) {
  await user.click(screen.getByRole('button', { name: 'More actions' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Permissions…' }));
  return screen.findByRole('dialog', { name: `Permissions: ${name}` });
}

describe('rights-driven UI (Phase 2 seed)', () => {
  it('bob sees HR but not Finance, and no New folder / Upload / admin links at the root', async () => {
    as('bob');
    renderApp('/browse');
    const grid = await screen.findByRole('grid', { name: 'Contents of Acme Corp' });
    expect(await within(grid).findByRole('rowheader', { name: 'HR' })).toBeInTheDocument();
    expect(within(grid).queryByRole('rowheader', { name: 'Finance' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New folder' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Upload' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Users' })).not.toBeInTheDocument();
  });

  it('shows the Admin section only to admins', async () => {
    as('admin');
    renderApp('/');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(await within(nav).findByRole('link', { name: 'Users' })).toHaveAttribute('href', '/admin/users');
    expect(within(nav).getByRole('link', { name: 'Roles' })).toBeInTheDocument();
  });

  it('a non-admin opening /admin/users gets the 403 page', async () => {
    as('alice');
    renderApp('/admin/users');
    expect(await screen.findByRole('heading', { level: 1, name: 'You do not have access' })).toBeInTheDocument();
  });
});

describe('permissions dialog (T2.40)', () => {
  it('breaks inheritance and grants bob Reader; bob then sees Download but not Check out', async () => {
    as('alice');
    const user = userEvent.setup();
    const first = renderApp('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    await openRow(user, 'Finance', 'Budget-2027.pdf');
    const docPath = first.router.state.location.pathname;
    const dialog = await openPermissionsOf(user, 'Budget-2027.pdf');
    expect(await within(dialog).findByText('Inherited from Finance')).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Break inheritance' }));
    expect(within(dialog).getByText('Inheritance will be broken when you save')).toBeInTheDocument();
    await user.type(within(dialog).getByRole('combobox', { name: 'Person, group or role' }), 'bob');
    await user.click(await screen.findByRole('option', { name: /Bob Brown/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('checkbox', { name: 'Download for Bob Brown' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Check out and add versions for Bob Brown' })).not.toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Save permissions' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    first.unmount();

    as('bob');
    renderApp(docPath);
    expect(await screen.findByRole('heading', { level: 1, name: 'Budget-2027.pdf' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check out' })).not.toBeInTheDocument();
  });

  it('a 412 on Save shows "These permissions changed, reload?"', async () => {
    as('alice');
    const user = userEvent.setup();
    renderApp('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    await openRow(user, 'Finance', 'Budget-2027.pdf');
    const dialog = await openPermissionsOf(user, 'Budget-2027.pdf');
    await user.click(await within(dialog).findByRole('button', { name: 'Break inheritance' }));
    server.use(http.put('*/api/v1/:kind/:id/acl', () => problem(412, 'VERSION_CONFLICT', 'Changed')));
    await user.click(within(dialog).getByRole('button', { name: 'Save permissions' }));
    const alert = await screen.findByRole('alertdialog', { name: 'These permissions changed, reload?' });
    expect(within(alert).getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  });
});

describe('move and trash (T2.41)', () => {
  it('moves a document with the keyboard dialog, deletes it, then restores it from the Trash', async () => {
    as('alice');
    const user = userEvent.setup();
    const { router } = renderApp('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    let grid = await screen.findByRole('grid', { name: 'Contents of Finance' });
    await user.click(await within(grid).findByRole('rowheader', { name: 'Q4-report.pdf' }));
    await user.click(screen.getByRole('button', { name: 'Move to…' }));
    const move = await screen.findByRole('dialog', { name: 'Move “Q4-report.pdf” to…' });
    const tree = within(move).getByRole('treegrid', { name: 'Destination folders' });
    // HR is dimmed for alice (no create there); Archive is under Finance.
    await user.click(await within(tree).findByRole('row', { name: /Finance/ }));
    await user.keyboard('{ArrowRight}');
    await user.click(await within(tree).findByRole('row', { name: /Archive/ }));
    expect(within(move).getByTestId('move-target')).toHaveTextContent('Destination: Archive');
    await user.click(within(move).getByRole('button', { name: 'Move here' }));
    await waitFor(() => expect(within(grid).queryByRole('rowheader', { name: 'Q4-report.pdf' })).not.toBeInTheDocument());
    expect(await screen.findByText(/Moved .*Q4-report.pdf.* to Archive|Moved 1 item to Archive/)).toBeInTheDocument();

    await router.navigate('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    await openRow(user, 'Finance', 'Archive');
    grid = await screen.findByRole('grid', { name: 'Contents of Archive' });
    await user.click(await within(grid).findByRole('rowheader', { name: 'Q4-report.pdf' }));
    await user.keyboard('{Delete}');
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete “Q4-report.pdf”?' });
    await user.click(within(confirm).getByRole('button', { name: 'Move to trash' }));
    await waitFor(() => expect(within(grid).queryByRole('rowheader', { name: 'Q4-report.pdf' })).not.toBeInTheDocument());

    await router.navigate('/trash');
    const trash = await screen.findByRole('grid', { name: 'Trash' });
    expect(within(trash).getByText('/Finance/Archive')).toBeInTheDocument();
    await user.click(within(trash).getByRole('button', { name: 'Restore Q4-report.pdf' }));
    expect(await screen.findByText('The trash is empty')).toBeInTheDocument();
  });

  it('explains a 409 on delete and puts the row back', async () => {
    as('alice');
    const user = userEvent.setup();
    renderApp('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    const grid = await screen.findByRole('grid', { name: 'Contents of Finance' });
    await user.click(await within(grid).findByRole('rowheader', { name: 'Budget-2027.pdf' }));
    server.use(http.delete('*/api/v1/documents/:id', () => problem(409, 'LEGAL_HOLD_ACTIVE', 'On hold')));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Move to trash' }));
    expect(await screen.findByText('“Budget-2027.pdf” is under legal hold and cannot be deleted.')).toBeInTheDocument();
    expect(await within(grid).findByRole('rowheader', { name: 'Budget-2027.pdf' })).toBeInTheDocument();
  });
});

describe('permanent deletion from the Trash', () => {
  const trashBudget = async (user: User) => {
    const { router } = renderApp('/browse');
    await openRow(user, 'Acme Corp', 'Finance');
    const grid = await screen.findByRole('grid', { name: 'Contents of Finance' });
    await user.click(await within(grid).findByRole('rowheader', { name: 'Budget-2027.pdf' }));
    await user.keyboard('{Delete}');
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Move to trash' }));
    await waitFor(() => expect(within(grid).queryByRole('rowheader', { name: 'Budget-2027.pdf' })).not.toBeInTheDocument());
    await router.navigate('/trash');
    return screen.findByRole('grid', { name: 'Trash' });
  };

  it('is not offered without documents.purge', async () => {
    as('alice');
    const user = userEvent.setup();
    const trash = await trashBudget(user);
    expect(within(trash).getByRole('button', { name: 'Restore Budget-2027.pdf' })).toBeInTheDocument();
    expect(within(trash).queryByRole('button', { name: /permanently/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).not.toBeInTheDocument();
  });

  it('asks an administrator to type the name, explains a refusal, then deletes', async () => {
    as('admin');
    const user = userEvent.setup();
    const trash = await trashBudget(user);
    await user.click(within(trash).getByRole('button', { name: 'Delete permanently: Budget-2027.pdf' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete “Budget-2027.pdf” permanently?' });
    expect(dialog).toHaveTextContent('This cannot be undone.');
    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' });
    await user.type(within(dialog).getByRole('textbox'), 'budget-2027.pdf');
    expect(confirm).toBeDisabled();
    await user.clear(within(dialog).getByRole('textbox'));
    await user.type(within(dialog).getByRole('textbox'), 'Budget-2027.pdf');

    server.use(http.post('*/api/v1/documents/:id/purge', () => problem(409, 'LEGAL_HOLD_ACTIVE', 'On hold'), { once: true }));
    await user.click(confirm);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A document under legal hold cannot be deleted.');
    await user.click(confirm);
    expect(await screen.findByText('“Budget-2027.pdf” permanently deleted')).toBeInTheDocument();
    expect(await screen.findByText('The trash is empty')).toBeInTheDocument();
  });

  it('empties the trash once EMPTY TRASH is typed', async () => {
    as('admin');
    const user = userEvent.setup();
    await trashBudget(user);
    await user.click(screen.getByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('dialog', { name: 'Empty the trash?' });
    const confirm = within(dialog).getByRole('button', { name: 'Empty trash' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByRole('textbox'), 'EMPTY TRASH');
    await user.click(confirm);
    expect(await screen.findByText(/Trash emptied: \d+ documents? permanently deleted/, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(await screen.findByText('The trash is empty')).toBeInTheDocument();
  });
});

describe('admin (T2.42)', () => {
  it('deactivates bob; bob\'s next call shows "Your account is disabled"', async () => {
    as('admin');
    const user = userEvent.setup();
    const first = renderApp('/admin/users');
    const table = await screen.findByRole('grid', { name: 'Users' });
    await user.click(await within(table).findByRole('button', { name: 'Deactivate Bob Brown' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Deactivate Bob Brown?' });
    await user.click(within(confirm).getByRole('button', { name: 'Deactivate' }));
    expect(await within(table).findByRole('button', { name: 'Reactivate Bob Brown' })).toBeInTheDocument();
    first.unmount();

    as('bob');
    renderApp('/browse');
    expect(await screen.findByRole('heading', { level: 1, name: 'Your account is disabled' })).toBeInTheDocument();
  });

  it('creates a custom role and gives ivan the indexer role from its Members dialog', async () => {
    as('admin');
    const user = userEvent.setup();
    renderApp('/admin/roles');
    const table = await screen.findByRole('grid', { name: 'Roles' });
    expect(await within(table).findByText('records-manager')).toBeInTheDocument();
    expect(within(table).queryByRole('button', { name: /^Delete Admin/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New role' }));
    let dialog = await screen.findByRole('dialog', { name: 'New role' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Key/ }), 'scanner');
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Scanner');
    await user.click(within(dialog).getByRole('checkbox', { name: /Review captured documents/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Create role' }));
    expect(await within(table).findByText('scanner')).toBeInTheDocument();

    await user.click(within(table).getByRole('button', { name: 'Members of Indexer…' }));
    dialog = await screen.findByRole('dialog', { name: 'Members of Indexer' });
    await user.click(within(dialog).getByRole('button', { name: /Add a user/ }));
    await user.click(await screen.findByRole('option', { name: 'Ivan Indexer' }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('list', { name: 'Members of Indexer' })).toHaveTextContent('Ivan Indexer');
  });
});

describe('my uploads (T2.43)', () => {
  it('lists my jobs with the failure as text and Retry only for retryable failures', async () => {
    as('alice');
    const user = userEvent.setup();
    renderApp('/uploads');
    const table = await screen.findByRole('grid', { name: 'My imports' });
    expect(await within(table).findByText(/^Failed: /)).toBeInTheDocument();
    const retry = within(table).getByRole('button', { name: 'Retry scan-batch-07.tif' });
    expect(retry).toBeEnabled();
    await user.click(retry);
    expect(await screen.findByText('Retrying “scan-batch-07.tif”')).toBeInTheDocument();
  });

  it('formats statuses as text', () => {
    const t = ((k: string, o?: Record<string, unknown>) => (o ? `${k}:${JSON.stringify(o)}` : k)) as never;
    expect(jobStatusText({ status: 'completed' } as never, t)).toBe('uploads.completed');
    expect(jobStatusText({ status: 'cancelled' } as never, t)).toBe('uploads.cancelled');
  });
});
