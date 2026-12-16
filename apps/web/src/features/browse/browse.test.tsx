import { getGetRootFolderQueryKey } from '@dms/api-client';
import { problem } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/setup';
import { renderApp } from '../../test/renderApp';

/** Folder "/Finance/Invoices/2026" of the mock sample data (INV-4471.pdf, Contract-2026.pdf locked by Bob, scan_0012.tif failed). */
const FOLDER_2026 = '0190f2a0-0000-7000-8000-000000000004';

const rowNames = (grid: HTMLElement) => within(grid).queryAllByRole('rowheader').map((c) => c.textContent);

describe('browse (T1.41)', () => {
  it('lists subfolders, opens a folder with Enter / double-click, and navigates back with breadcrumbs', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    const { router } = renderApp('/browse');

    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Contents of Acme Corp' });
    expect(rowNames(grid)).toEqual(['Finance', 'HR', 'Legal']);
    expect(screen.getByText('3 items')).toBeInTheDocument();

    // Tree shows the root's subfolders once loaded.
    const tree = screen.getByRole('treegrid', { name: 'Folder tree' });
    await waitFor(() => expect(within(tree).getAllByRole('row').length).toBe(4));

    await user.dblClick(within(grid).getByRole('rowheader', { name: 'Finance' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Finance' })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/^\/browse\/.+/);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Finance' })).toHaveFocus());

    // Keyboard: focus the grid, arrow to "Invoices", Enter opens it.
    const financeGrid = await screen.findByRole('grid', { name: 'Contents of Finance' });
    await user.click(within(financeGrid).getByRole('rowheader', { name: 'Invoices' }));
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { level: 1, name: 'Invoices' })).toBeInTheDocument();

    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByText('Invoices').closest('[aria-current="page"]')).not.toBeNull();
    await user.click(within(crumbs).getByRole('link', { name: 'Acme Corp' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/browse');
  });

  it('shows documents with text status badges and the details panel for the selection', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    const { router } = renderApp(`/browse/${FOLDER_2026}`);
    const grid = await screen.findByRole('grid', { name: 'Contents of 2026' });
    expect(rowNames(grid)).toEqual(['Contract-2026.pdf', 'INV-4471.pdf', 'scan_0012.tif']);
    const contract = within(grid).getByRole('rowheader', { name: 'Contract-2026.pdf' }).closest('[role="row"]') as HTMLElement;
    expect(within(contract).getByText('Checked out by Bob Brown')).toBeInTheDocument();
    const scan = within(grid).getByRole('rowheader', { name: 'scan_0012.tif' }).closest('[role="row"]') as HTMLElement;
    expect(within(scan).getByText('Failed')).toBeInTheDocument();

    await user.click(within(grid).getByRole('rowheader', { name: 'INV-4471.pdf' }));
    const details = screen.getByRole('complementary', { name: 'Details' });
    expect(await within(details).findByText('v1')).toBeInTheDocument();
    expect(within(details).getByText('application/pdf')).toBeInTheDocument();
    // Selection is part of the URL (deep link restores it).
    expect(router.state.location.search).toMatch(/sel=/);
  });

  it('keeps sorting in the URL and restores it from a deep link', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    const { router } = renderApp(`/browse/${FOLDER_2026}?sort=name&dir=desc`);
    const grid = await screen.findByRole('grid', { name: 'Contents of 2026' });
    expect(rowNames(grid)).toEqual(['scan_0012.tif', 'INV-4471.pdf', 'Contract-2026.pdf']);
    expect(within(grid).getByRole('columnheader', { name: 'Name' })).toHaveAttribute('aria-sort', 'descending');

    await user.click(within(grid).getByRole('columnheader', { name: 'Modified' }));
    expect(router.state.location.search).toContain('sort=modified');
    expect(rowNames(grid)).toEqual(['INV-4471.pdf', 'Contract-2026.pdf', 'scan_0012.tif']);
  });

  it('creates folders (tree and grid update) and rejects a duplicate name', async () => {
    const user = userEvent.setup();
    renderApp('/browse');
    expect(await screen.findByRole('heading', { name: 'This folder is empty' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New folder' }));
    const dialog = screen.getByRole('dialog', { name: 'New folder' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Folder name' }), 'Finance{Enter}');
    expect(await screen.findByText('Folder “Finance” created')).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Contents of Acme Corp' });
    expect(rowNames(grid)).toEqual(['Finance']);
    const tree = screen.getByRole('treegrid', { name: 'Folder tree' });
    await waitFor(() => expect(within(tree).getByText('Finance')).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'New folder' }));
    const again = screen.getByRole('dialog', { name: 'New folder' });
    await user.type(within(again).getByRole('textbox', { name: 'Folder name' }), 'finance{Enter}');
    expect(await within(again).findByText('An item with this name already exists in this folder.')).toBeInTheDocument();
  });

  it('renames with F2 (If-Match) and shows "This item changed, reload?" on a 412', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    renderApp(`/browse/${FOLDER_2026}`);
    const grid = await screen.findByRole('grid', { name: 'Contents of 2026' });

    await user.click(within(grid).getByRole('rowheader', { name: 'INV-4471.pdf' }));
    await user.keyboard('{F2}');
    let dialog = screen.getByRole('dialog', { name: 'Rename “INV-4471.pdf”' });
    const input = within(dialog).getByRole('textbox', { name: 'New name' });
    await user.clear(input);
    await user.type(input, 'ACME INV-4471{Enter}');
    await waitFor(() => expect(rowNames(grid)).toContain('ACME INV-4471'));

    // Someone else renamed it meanwhile: the API answers 412.
    server.use(http.patch('*/api/v1/documents/:id', () => problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)')));
    await user.click(within(grid).getByRole('rowheader', { name: 'ACME INV-4471' }));
    await user.keyboard('{F2}');
    dialog = screen.getByRole('dialog', { name: 'Rename “ACME INV-4471”' });
    await user.type(within(dialog).getByRole('textbox', { name: 'New name' }), ' (2){Enter}');
    expect(await screen.findByRole('alertdialog', { name: 'This item changed, reload?' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('opens a document in the viewer with a double-click', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const user = userEvent.setup();
    const { router } = renderApp(`/browse/${FOLDER_2026}`);
    const grid = await screen.findByRole('grid', { name: 'Contents of 2026' });
    await user.dblClick(within(grid).getByRole('rowheader', { name: 'INV-4471.pdf' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'INV-4471.pdf' })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/^\/documents\//);
  });

  it('recovers when the cached root folder no longer exists (tenant reseeded while the tab was open)', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const { queryClient } = renderApp('/browse');
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();

    // The cached root now points at a folder that is gone: folder and children both answer 404.
    const STALE = '0190f2a0-0000-7000-8000-0000000000ff';
    server.use(
      http.get(`*/api/v1/folders/${STALE}`, () => problem(404, 'NOT_FOUND', 'Folder not found')),
      http.get(`*/api/v1/folders/${STALE}/children`, () => problem(404, 'NOT_FOUND', 'Folder not found')),
    );
    const key = getGetRootFolderQueryKey();
    const root = queryClient.getQueryData<{ id: string }>(key)!;
    queryClient.setQueryData(key, { ...root, id: STALE });

    // Browse fetches the root again instead of showing "Page not found".
    await waitFor(() => expect(queryClient.getQueryData<{ id: string }>(key)?.id).toBe(root.id));
    expect(await screen.findByRole('grid', { name: 'Contents of Acme Corp' })).toBeInTheDocument();
    expect(screen.queryByText('NOT_FOUND')).not.toBeInTheDocument();
  });

  it('shows "folder not found" (not the app-wide error page) for a missing folder in the URL', async () => {
    localStorage.setItem('dms.mock.sample', '1');
    const GONE = '0190f2a0-0000-7000-8000-0000000000fe';
    server.use(
      http.get(`*/api/v1/folders/${GONE}`, () => problem(404, 'NOT_FOUND', 'Folder not found')),
      http.get(`*/api/v1/folders/${GONE}/children`, () => problem(404, 'NOT_FOUND', 'Folder not found')),
    );
    renderApp(`/browse/${GONE}`);
    expect(await screen.findByRole('heading', { level: 1, name: 'Folder not found' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the top folder' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Page not found' })).not.toBeInTheDocument();
  });
});

