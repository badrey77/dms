import { problem } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http } from 'msw';
import { describe, expect, it } from 'vitest';
import { server } from '../../test/setup';
import { renderApp } from '../../test/renderApp';
import { activityLabel } from './ActivityTab';
import { DEFAULT_PAGE_WIDTH, displaySize, nextZoom } from '@dms/viewer-core';
import { documentHref } from './paths';

/** Mock sample ids (deterministic): INV-4471.pdf (3 pages, active) and Contract-2026.pdf (checked out by Bob Brown). */
const INVOICE = '0190f2a0-0000-7000-8000-d0c000000001';
const CONTRACT = '0190f2a0-0000-7000-8000-d0c000000004';

function openSample(path: string) {
  localStorage.setItem('dms.mock.sample', '1');
  return renderApp(path);
}

describe('viewer helpers', () => {
  it('zoom steps, page boxes with rotation, and URLs', () => {
    expect(nextZoom(1, 1)).toBe(1.25);
    expect(nextZoom(1, -1)).toBe(0.75);
    expect(nextZoom(3, 1)).toBe(4);
    expect(nextZoom(4, 1)).toBe(4);
    expect(nextZoom(1.1, -1)).toBe(1);
    expect(displaySize({ width: DEFAULT_PAGE_WIDTH, height: 1224 }, 1, 0)).toEqual({ width: DEFAULT_PAGE_WIDTH, height: 1224 });
    expect(displaySize({ width: DEFAULT_PAGE_WIDTH, height: 1224 }, 1, 90)).toEqual({ width: 1224, height: DEFAULT_PAGE_WIDTH });
    expect(documentHref('d1')).toBe('/documents/d1');
    expect(documentHref('d1', { version: 2, page: 3, tab: 'versions' })).toBe('/documents/d1?v=2&page=3&tab=versions');
    expect(activityLabel('document.checked_in', (k, o) => String(o?.defaultValue ?? k))).toBe('Checked in');
  });
});

describe('viewer v1 (T1.43)', () => {
  it('shows the header, "Page 1 of 3", page images, zoom, next page and the thumbnail rail', async () => {
    const user = userEvent.setup();
    const { router } = openSample(documentHref(INVOICE));
    expect(await screen.findByRole('heading', { level: 1, name: 'INV-4471.pdf' })).toBeInTheDocument();
    expect(await screen.findByText('Page 1 of 3')).toBeInTheDocument();
    expect(screen.getByTestId('current-version')).toHaveTextContent('v1');
    const pages = screen.getByRole('region', { name: 'Pages of INV-4471.pdf' });
    const img = within(pages).getByRole('img', { name: 'Page 1 of 3, INV-4471.pdf' });
    expect(img).toHaveAttribute('src', `/api/v1/documents/${INVOICE}/pages/1?size=view&version=1`);

    expect(screen.getByTestId('zoom-level')).toHaveTextContent('100%');
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByTestId('zoom-level')).toHaveTextContent('125%');
    await user.click(screen.getByRole('button', { name: 'Rotate view' }));

    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByText('Page 2 of 3')).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toContain('page=2'));

    const rail = screen.getByRole('navigation', { name: 'Page thumbnails' });
    await user.click(within(rail).getByRole('button', { name: 'Page 3' }));
    expect(screen.getByText('Page 3 of 3')).toBeInTheDocument();
    expect(within(rail).getByRole('button', { name: 'Page 3' })).toHaveAttribute('aria-current', 'page');

    // Keyboard in the page area: Home / End (URL updates must not move focus away from it).
    pages.focus();
    await user.keyboard('{Home}');
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    await user.keyboard('{End}');
    expect(screen.getByText('Page 3 of 3')).toBeInTheDocument();
    expect(pages).toHaveFocus();
  });

  it('shows "Document not found" for an unknown id', async () => {
    openSample(documentHref('0190f2a0-0000-7000-8000-ffffffffffff'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Document not found' })).toBeInTheDocument();
  });
});

describe('checkout / check-in / versions / activity (T1.44–T1.46)', () => {
  it('check out → "Checked out by you" → check in a new file with a comment → v2; versions; old version banner; activity', async () => {
    const user = userEvent.setup();
    const { router } = openSample(documentHref(INVOICE));
    await screen.findByText('Page 1 of 3');

    await user.click(screen.getByRole('button', { name: 'Check out' }));
    expect(await screen.findByText('Checked out by you', { selector: 'p' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Check in…' }));
    const dialog = screen.getByRole('dialog', { name: 'Check in “INV-4471.pdf”' });
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    await user.upload(input, new File(['%PDF v2'], 'invoice-acme-v2.pdf', { type: 'application/pdf' }));
    expect(within(dialog).getByTestId('checkin-file')).toHaveTextContent('invoice-acme-v2.pdf');
    await user.type(within(dialog).getByRole('textbox', { name: 'Comment' }), 'corrected total');
    await user.click(within(dialog).getByRole('button', { name: 'Check in new version' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId('current-version')).toHaveTextContent('v2'));
    expect(screen.queryByText('Checked out by you', { selector: 'p' })).toBeNull();

    // Versions tab: v2 (with comment) and v1.
    await user.click(screen.getByRole('tab', { name: 'Versions' }));
    const rows = await screen.findAllByTestId('version-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('v2');
    expect(rows[0]).toHaveTextContent('Alice Martin');
    expect(rows[0]).toHaveTextContent('“corrected total”');
    expect(rows[1]).toHaveTextContent('v1');

    await user.click(screen.getByRole('link', { name: /^v1 ?, view this version$/ }));
    expect(await screen.findByText('Viewing v1, not current')).toBeInTheDocument();
    expect(router.state.location.search).toContain('v=1');
    const pages = screen.getByRole('region', { name: 'Pages of INV-4471.pdf' });
    expect(within(pages).getByRole('img', { name: 'Page 1 of 3, INV-4471.pdf' })).toHaveAttribute(
      'src',
      `/api/v1/documents/${INVOICE}/pages/1?size=view&version=1`,
    );

    // Activity, newest first. jsdom does not load <img>, but the word overlay reads the page text, which counts
    // as a view (PIPE T3.23): leave the "Viewed" rows out.
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    const activity = (await screen.findAllByTestId('activity-row')).filter((a) => within(a).getByTestId('activity-action').textContent !== 'Viewed');
    expect(activity.map((a) => within(a).getByTestId('activity-action').textContent)).toEqual(['Checked in', 'Checked out', 'Created']);
    expect(activity[0]).toHaveTextContent('v2');
    expect(activity[0]).toHaveTextContent('Alice Martin');
  });

  it('cancel checkout releases the lock', async () => {
    const user = userEvent.setup();
    openSample(documentHref(INVOICE));
    await screen.findByText('Page 1 of 3');
    await user.click(screen.getByRole('button', { name: 'Check out' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel checkout' }));
    expect(await screen.findByRole('button', { name: 'Check out' })).toBeEnabled();
    expect(screen.queryByText('Checked out by you', { selector: 'p' })).toBeNull();
  });

  it("another user's checkout: holder shown, Check out disabled with the reason", async () => {
    openSample(documentHref(CONTRACT));
    await screen.findByRole('heading', { level: 1, name: 'Contract-2026.pdf' });
    const banner = screen.getByText('Checked out by Bob Brown', { selector: 'p' });
    expect(banner).toBeInTheDocument();
    const checkout = screen.getByRole('button', { name: 'Check out' });
    expect(checkout).toBeDisabled();
    expect(checkout).toHaveAccessibleDescription(/you cannot check it out or add a version until it is checked in/);
    expect(screen.queryByRole('button', { name: 'Check in…' })).toBeNull();
  });

  it('a failed check-in job shows the reason', async () => {
    const user = userEvent.setup();
    openSample(documentHref(INVOICE));
    await screen.findByText('Page 1 of 3');
    await user.click(screen.getByRole('button', { name: 'Check out' }));
    await user.click(await screen.findByRole('button', { name: 'Check in…' }));
    const dialog = screen.getByRole('dialog');
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, new File(['x'], 'eicar.pdf', { type: 'application/pdf' }));
    await user.click(within(dialog).getByRole('button', { name: 'Check in new version' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Failed: malware detected');
  });

  it('a lock conflict on checkout is reported', async () => {
    server.use(http.post('*/api/v1/documents/:id/checkout', () => problem(409, 'DOCUMENT_LOCKED', 'Document is checked out', 'Checked out by Bob Brown.')));
    const user = userEvent.setup();
    openSample(documentHref(INVOICE));
    await screen.findByText('Page 1 of 3');
    await user.click(screen.getByRole('button', { name: 'Check out' }));
    expect(await screen.findByText('Could not change the checkout')).toBeInTheDocument();
    expect(screen.getByText('The document is checked out by someone else.')).toBeInTheDocument();
  });
});
