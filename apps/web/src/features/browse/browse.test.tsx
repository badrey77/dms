import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../test/renderApp';

describe('browse with folders (mock sample data)', () => {
  it('lists subfolders, navigates via list and breadcrumbs, and syncs the tree', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    const { router } = renderApp('/browse');

    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Contents of Acme Corp' });
    expect(within(table).getAllByRole('row')).toHaveLength(4); // header + Finance, HR, Legal
    expect(screen.getByText('3 items')).toBeInTheDocument();

    // Tree shows the root's subfolders once loaded.
    const tree = screen.getByRole('treegrid', { name: 'Folder tree' });
    await waitFor(() => expect(within(tree).getAllByRole('row').length).toBe(4));

    await user.click(within(table).getByRole('link', { name: 'Finance' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Finance' })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/^\/browse\/.+/);
    // Route change moves focus to the new h1.
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Finance' })).toHaveFocus());

    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByText('Finance').closest('[aria-current="page"]')).not.toBeNull();
    await user.click(within(crumbs).getByRole('link', { name: 'Acme Corp' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/browse');
  });
});
