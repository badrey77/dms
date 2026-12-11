import { getRootFolder, listFolderChildren, pageImageUrl } from '@dms/api-client';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { documentHref } from './viewer/paths';

/** Phase 3 screens on the `phase3` mock seed (alice): viewer text/find, restore, home, preferences. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase3');
  delete document.documentElement.dataset.density;
});

async function docId(path: string[], name: string) {
  let folderId = (await getRootFolder()).id;
  for (const segment of path) folderId = (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === segment)!.id;
  return (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === name)!.id;
}

describe('viewer: Text / Both views and find in document (T3.41)', () => {
  it('shows selectable text, finds "revenue" with "1 of N", and steps with Enter / Shift+Enter', async () => {
    const user = userEvent.setup();
    const id = await docId(['Finance'], 'Annual report.pdf');
    renderApp(documentHref(id));
    expect(await screen.findByRole('heading', { level: 1, name: 'Annual report.pdf' })).toBeInTheDocument();
    expect(await screen.findByText('Page 1 of 120')).toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Text' }));
    const text = await screen.findByRole('region', { name: 'Text of Annual report.pdf' });
    expect(await within(text).findByText(/Group revenue rose to 412 million/)).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Pages of Annual report.pdf' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Both' }));
    expect(screen.getByRole('region', { name: 'Pages of Annual report.pdf' })).toBeInTheDocument();
    const find = screen.getByRole('searchbox', { name: 'Find in document' });
    await user.type(find, 'revenue');
    const status = screen.getByTestId('find-status');
    await waitFor(() => expect(status).toHaveTextContent(/^1 of \d+$/), { timeout: 10_000 });
    const count = Number(/of (\d+)/.exec(status.textContent ?? '')![1]);
    expect(count).toBeGreaterThan(10);
    expect(text.querySelector('mark[data-active="true"]')).toHaveTextContent(/revenue/i);
    await user.keyboard('{Enter}');
    expect(status).toHaveTextContent(`2 of ${count}`);
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(status).toHaveTextContent(`1 of ${count}`);
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(status).toHaveTextContent(`${count} of ${count}`);
    expect(screen.getByText('Page 118 of 120')).toBeInTheDocument();
  }, 30_000);
});

describe('restore as new version and download menu (T3.42)', () => {
  it('restores v1 as v3 from the Versions tab, with a confirmation', async () => {
    const user = userEvent.setup();
    const id = await docId(['Finance', 'Invoices'], 'INV-4471.pdf');
    const { router } = renderApp(documentHref(id, { version: 1, tab: 'versions' }));
    expect(await screen.findByText('Viewing v1, not current')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Download' }));
    const menu = await screen.findByRole('menu', { name: 'Download' });
    expect(within(menu).getByRole('menuitem', { name: /^Original/ })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: /^Version 2/ })).toBeInTheDocument();
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: 'Restore as new version (v1)' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore v1 as a new version?' });
    expect(dialog).toHaveTextContent('This creates v3 with the content of v1.');
    await user.click(within(dialog).getByRole('button', { name: 'Restore as v3' }));
    await waitFor(() => expect(screen.getByTestId('current-version')).toHaveTextContent('v3'));
    expect(router.state.location.search).not.toContain('v=');
    const rows = await screen.findAllByTestId('version-row');
    expect(rows[0]).toHaveTextContent('Restored from v1');
  });

  it('hides restore when the document is checked out by someone else', async () => {
    const user = userEvent.setup();
    const id = await docId(['Finance', 'Invoices'], 'INV-4471.pdf');
    localStorage.setItem('dms.mock.user.acme', 'maria');
    const first = renderApp(documentHref(id));
    await user.click(await screen.findByRole('button', { name: 'Check out' }));
    expect((await screen.findAllByText('Checked out by you', { exact: true }))[0]).toBeInTheDocument();
    first.unmount();
    localStorage.setItem('dms.mock.user.acme', 'alice');
    renderApp(documentHref(id, { tab: 'versions' }));
    expect(await screen.findAllByTestId('version-row')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /^Restore as new version/ })).not.toBeInTheDocument();
  });
});

describe('home and preferences (T3.43)', () => {
  it('lists recently viewed and checked-out documents', async () => {
    const user = userEvent.setup();
    const id = await docId(['Finance', 'Invoices'], 'INV-4471.pdf');
    const doc = renderApp(documentHref(id));
    await user.click(await screen.findByRole('button', { name: 'Check out' }));
    expect((await screen.findAllByText('Checked out by you', { exact: true }))[0]).toBeInTheDocument();
    doc.unmount();
    // jsdom does not load <img>: make the page-1 request a browser makes (the view the server records).
    await fetch(new URL(pageImageUrl(id, 1, { size: 'thumb' }), window.location.origin));

    renderApp('/');
    const recent = await screen.findByRole('region', { name: 'Recently viewed' });
    expect(await within(recent).findByRole('link', { name: 'INV-4471.pdf' })).toHaveAttribute('href', documentHref(id));
    const mine = screen.getByRole('region', { name: 'Checked out by me' });
    expect(await within(mine).findByRole('link', { name: 'INV-4471.pdf' })).toBeInTheDocument();
  });

  it('opens Preferences from the avatar menu; Compact applies at once and persists', async () => {
    const user = userEvent.setup();
    const first = renderApp('/');
    await user.click(await screen.findByRole('button', { name: /account menu$/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Preferences' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Preferences' })).toBeInTheDocument();
    const density = await screen.findByRole('radiogroup', { name: 'Density' });
    await user.click(within(density).getByRole('radio', { name: /^Compact/ }));
    await waitFor(() => expect(document.documentElement.dataset.density).toBe('compact'));
    expect(await screen.findByText('Preferences saved')).toBeInTheDocument();
    first.unmount();

    // A fresh start (as after sign-out / sign-in) reads it back from the server.
    localStorage.removeItem('dms.preferences');
    document.documentElement.dataset.density = 'comfortable';
    renderApp('/settings');
    await waitFor(() => expect(document.documentElement.dataset.density).toBe('compact'));
    expect(within(await screen.findByRole('radiogroup', { name: 'Density' })).getByRole('radio', { name: /^Compact/ })).toBeChecked();
  });
});
