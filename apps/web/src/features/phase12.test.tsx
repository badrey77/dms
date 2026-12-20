import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';

/** Phase 12 screens on the acme mock tenant (`dms.mock.sample=phase12`): task inbox, task detail with a required comment, Workflow tab, Admin. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase12');
});

describe('Task inbox and detail (T12.40, T12.41)', () => {
  it('a group task waits in Queue; Reject needs a comment; Approve completes it', async () => {
    setMockUser('acme', 'alice');
    const user = userEvent.setup();
    renderApp('/tasks');
    await screen.findByRole('heading', { level: 1, name: 'Tasks' });
    expect(await screen.findByText('Nothing assigned to you')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: /^Queue/ }));
    const grid = await screen.findByRole('grid', { name: 'Queue' });
    expect(within(grid).getByText('Review invoice INV-4800')).toBeInTheDocument();
    expect(within(grid).getByText('AP clerks')).toBeInTheDocument();

    await user.click(within(grid).getByRole('button', { name: 'Open Review invoice INV-4800' }));
    await screen.findByTestId('task-detail');
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(await screen.findByText(/A comment is required to Reject/)).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'ok');
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByRole('heading', { level: 1, name: 'Tasks' });
    await user.click(screen.getByRole('tab', { name: /^Queue/ }));
    expect(await screen.findByText('The queue is empty')).toBeInTheDocument();
  });

  it('the manager sees the overdue task with text and an icon', async () => {
    setMockUser('acme', 'maria');
    renderApp('/tasks');
    const grid = await screen.findByRole('grid', { name: 'Mine' });
    await waitFor(() => expect(within(grid).getByText(/Overdue 1 day/)).toBeInTheDocument());
    expect(screen.getByText('1 task is overdue')).toBeInTheDocument();
  });
});

describe('Workflow tab and Admin (T12.42, T12.43)', () => {
  it('the tab shows the run with its history and the badge says In workflow', async () => {
    setMockUser('acme', 'alice');
    const user = userEvent.setup();
    renderApp('/tasks');
    await user.click(await screen.findByRole('tab', { name: /^All/ }));
    const grid = await screen.findByRole('grid', { name: 'All' });
    await user.click(within(grid).getAllByRole('link', { name: 'INV-4800.pdf' })[0]!);
    expect(await screen.findByTestId('lifecycle-badge')).toHaveTextContent('In workflow');
    await user.click(screen.getByRole('tab', { name: 'Workflow' }));
    const tab = await screen.findByTestId('workflow-tab');
    expect(await within(tab).findByText('Workflow started')).toBeInTheDocument();
    expect(within(tab).getByText('Running')).toBeInTheDocument();
  });

  it('Admin lists the versions and disables one; a non-admin gets the access page', async () => {
    setMockUser('acme', 'admin');
    const user = userEvent.setup();
    renderApp('/admin/workflows');
    const grid = await screen.findByRole('grid', { name: 'Workflows' });
    expect(within(grid).getAllByText('On filing: invoice')).toHaveLength(2);
    await user.click(within(grid).getByRole('button', { name: 'Disable Invoice approval v2' }));
    expect(await screen.findByText('Invoice approval v2 is disabled')).toBeInTheDocument();
  });

  it('a user without admin.workflows cannot open Admin, Workflows', async () => {
    setMockUser('acme', 'maria');
    renderApp('/admin/workflows');
    expect(
      await screen.findByRole('heading', { name: 'You do not have access' }),
    ).toBeInTheDocument();
  });
});
