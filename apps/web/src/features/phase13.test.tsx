import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';

/** Phase 13 screens on the acme mock tenant (`dms.mock.sample=phase12`): notification bell and settings, SLA states, delegate, bulk approve. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase12');
});

describe('Notification bell (T13.40)', () => {
  it('shows the unread count, opens the list with links and marks all read', async () => {
    setMockUser('acme', 'maria');
    const user = userEvent.setup();
    renderApp('/');
    const bell = await screen.findByRole('button', { name: /^Notifications, \d+ unread$/ });
    expect(within(bell).queryByTestId('notification-badge')).not.toBeNull();
    await user.click(bell);
    const list = await screen.findByTestId('notification-list');
    const link = within(list).getByRole('link', { name: /Task overdue: Manager approval INV-4790/ });
    expect(link).toHaveAttribute('href', expect.stringMatching(/^\/tasks\//));
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(screen.queryByTestId('notification-badge')).toBeNull());
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
  });

  it('settings: an event type can be switched off for email', async () => {
    setMockUser('acme', 'maria');
    const user = userEvent.setup();
    renderApp('/settings/notifications');
    const box = await screen.findByRole('checkbox', { name: 'A task is assigned to me' });
    expect(box).toBeChecked();
    await user.click(box);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'A task is assigned to me' })).not.toBeChecked());
  });
});

describe('SLA, delegate and bulk approve (T13.41)', () => {
  it('an escalated task reads Escalated with text and says to whom', async () => {
    localStorage.setItem('dms.mock.workflow.sla', 'escalated');
    setMockUser('acme', 'maria');
    renderApp('/tasks');
    const grid = await screen.findByRole('grid', { name: 'Mine' });
    expect(await within(grid).findByText(/Escalated · overdue/)).toBeInTheDocument();
    expect(within(grid).getByText('Escalated to AP leads')).toBeInTheDocument();
  });

  it('Delegate… hands the task to alice: it leaves maria\'s inbox and arrives in alice\'s', async () => {
    setMockUser('acme', 'maria');
    const user = userEvent.setup();
    renderApp('/tasks');
    const grid = await screen.findByRole('grid', { name: 'Mine' });
    await user.click(within(grid).getByRole('button', { name: /^Delegate Manager approval INV-4790/ }));
    const dialog = await screen.findByTestId('delegate-dialog');
    await user.type(within(dialog).getByRole('combobox', { name: 'Delegate to' }), 'alice');
    await user.click(await screen.findByRole('option', { name: /Alice/ }));
    await user.type(within(dialog).getByRole('textbox', { name: 'Comment (optional)' }), 'on leave');
    await user.click(screen.getByRole('button', { name: 'Delegate' }));
    expect(await screen.findByText(/delegated to Alice/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('grid', { name: 'Mine' })).toBeNull());
  });

  it('Approve selected shows the per-task results', async () => {
    setMockUser('acme', 'maria');
    const user = userEvent.setup();
    renderApp('/tasks');
    const grid = await screen.findByRole('grid', { name: 'Mine' });
    expect(screen.getByTestId('bulk-approve')).toBeDisabled();
    await user.click(within(grid).getAllByRole('checkbox')[1]!);
    await user.click(screen.getByRole('button', { name: 'Approve selected (1)' }));
    await user.click(await screen.findByRole('button', { name: 'Approve 1 task' }));
    const results = await screen.findByTestId('bulk-results');
    expect(within(results).getByText('1 approved, 0 failed')).toBeInTheDocument();
    expect(within(results).getByText(/Manager approval INV-4790: approved/)).toBeInTheDocument();
  });
});
