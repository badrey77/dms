import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';

/** Phase 5 screens on the `phase5` mock seed: search (alice), saved searches, invite user and admin folders (admin). */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase5');
  setMockUser('acme', 'alice');
});

describe('Search S10 (T5.40, T5.41)', () => {
  it('turns field terms into chips, announces the count, filters by facet and keeps the state in the URL', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/search');
    const input = await screen.findByRole('searchbox', { name: 'Search query' });
    await user.type(input, 'vendor:"Acme SA" amount:[[1000 TO 5000]{Enter}');
    const chips = await screen.findByRole('list', { name: 'Field terms' });
    expect(within(chips).getAllByTestId('query-chip').map((c) => c.textContent)).toEqual(['vendor:"Acme SA"', 'amount:[1000 TO 5000]']);
    const status = screen.getByTestId('search-count');
    await waitFor(() => expect(status).toHaveTextContent(/^\d+ results$/));
    const before = Number(status.textContent!.split(' ')[0]);
    expect(router.state.location.search).toContain('q=vendor');

    const tags = await screen.findByRole('group', { name: 'Tags' });
    const paid = within(tags).getByRole('checkbox', { name: /^paid/ });
    await user.click(paid);
    await waitFor(() => expect(Number(status.textContent!.split(' ')[0])).toBeLessThan(before));
    expect(router.state.location.search).toContain('f.tags=paid');
    expect(paid).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(Number(status.textContent!.split(' ')[0])).toBe(before));

    // Removing a chip searches again.
    await user.click(screen.getByRole('button', { name: 'Remove term amount:[1000 TO 5000]' }));
    await waitFor(() => expect(Number(status.textContent!.split(' ')[0])).toBeGreaterThan(before));
  }, 30_000);

  it('renders snippets as text with marks and links the hit page with Find prefilled', async () => {
    renderApp('/search?q=%22payment+is+due%22');
    const results = await screen.findByRole('list', { name: 'Results' });
    const item = within(results).getAllByTestId('search-result')[0]!;
    expect(within(item).getAllByText('Payment', { selector: 'mark' }).length).toBeGreaterThan(0);
    const pageLink = within(item).getAllByTestId('hit-page')[0]!;
    expect(pageLink).toHaveTextContent('p. 2');
    expect(pageLink.getAttribute('href')).toMatch(/\?page=2&find=Payment$/);
  });
});

describe('global search (T5.42)', () => {
  it('focuses with / (not while typing) and Enter opens the results', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/');
    const box = await screen.findByRole('combobox', { name: 'Search documents' });
    await user.keyboard('/');
    expect(box).toHaveFocus();
    await user.type(box, 'acme');
    expect(await screen.findByRole('option', { name: /vendor:"Acme SA"/ })).toBeInTheDocument();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/search'));
    expect(router.state.location.search).toBe('?q=acme');
  });
});

describe('saved searches (T5.43)', () => {
  it('saves a search shared with the finance group; maria sees and runs it', async () => {
    const user = userEvent.setup();
    const first = renderApp('/search?q=acme');
    await screen.findByTestId('search-result', undefined, { timeout: 5000 }).catch(() => undefined);
    await user.click(await screen.findByRole('button', { name: 'Save search' }));
    const dialog = await screen.findByRole('dialog', { name: 'Save search' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Big Acme invoices');
    await user.type(within(dialog).getByRole('combobox', { name: 'Person or group' }), 'fin');
    await user.click(await screen.findByRole('option', { name: /finance \(group\)/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(within(dialog).getByRole('list', { name: 'Shared with' })).toHaveTextContent('finance (group)');
    await user.click(within(dialog).getByRole('button', { name: 'Save search' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    first.unmount();

    setMockUser('acme', 'maria');
    const second = renderApp('/search/saved');
    const run = await screen.findByRole('link', { name: 'Run Big Acme invoices' });
    expect(screen.getByText('Shared with you')).toBeInTheDocument();
    await user.click(run);
    await waitFor(() => expect(second.router.state.location.search).toBe('?q=acme'));
  }, 30_000);
});

describe('admin (T5.44, T5.45)', () => {
  beforeEach(() => setMockUser('acme', 'admin'));

  it('invites a user and shows 409 inline for an existing email', async () => {
    const user = userEvent.setup();
    renderApp('/admin/users');
    await user.click(await screen.findByRole('button', { name: 'Invite user' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite user' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Email/ }), 'bob@acme.test');
    await user.type(within(dialog).getByRole('textbox', { name: /^Display name/ }), 'Bob again');
    await user.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    expect(await within(dialog).findByText('A user with this email already exists.')).toBeInTheDocument();

    await user.clear(within(dialog).getByRole('textbox', { name: /^Email/ }));
    await user.type(within(dialog).getByRole('textbox', { name: /^Email/ }), 'nina@acme.test');
    await user.click(within(dialog).getByRole('checkbox', { name: 'finance' }));
    await user.click(within(dialog).getByRole('button', { name: 'Send invitation' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const row = (await screen.findByText('nina@acme.test')).closest('[role="row"]') as HTMLElement;
    expect(within(row).getByText('Invited')).toBeInTheDocument();
    expect(within(row).getByText('finance')).toBeInTheDocument();
  }, 30_000);

  it('lists every folder, marks HR / Private, takes ownership with a reason, then opens its permissions', async () => {
    const user = userEvent.setup();
    renderApp('/admin/folders');
    await screen.findByRole('grid', { name: 'Folders' });
    const take = await screen.findByRole('button', { name: 'Take ownership of HR / Private…' });
    expect(screen.getAllByText('No admin access')).toHaveLength(1);
    await user.click(take);
    const dialog = await screen.findByRole('dialog', { name: 'Take ownership of “HR / Private”' });
    await user.click(within(dialog).getByRole('button', { name: 'Take ownership' }));
    expect(await within(dialog).findByText('Enter the reason for taking ownership.')).toBeInTheDocument();
    await user.type(within(dialog).getByRole('textbox', { name: /^Reason/ }), 'Audit request #12');
    await user.click(within(dialog).getByRole('button', { name: 'Take ownership' }));
    expect(await screen.findByRole('dialog', { name: 'Permissions: HR / Private' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryAllByText('No admin access')).toHaveLength(0));
  }, 30_000);

  it('is forbidden and hidden without admin.acls', async () => {
    setMockUser('acme', 'alice');
    renderApp('/admin/folders');
    expect(await screen.findByRole('heading', { level: 1, name: 'You do not have access' })).toBeInTheDocument();
    expect(within(screen.getByRole('navigation', { name: 'Main' })).queryByRole('link', { name: 'Folders' })).not.toBeInTheDocument();
  });
});
