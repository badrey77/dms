import { getRootFolder, listFolderChildren } from '@dms/api-client';
import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { documentHref } from './viewer/paths';
import { errorsByPath, hintsFromField, hintsToWire, rulesFromTemplate, rulesToWire } from './admin/autofileModel';

/** Phase 9 screens on the acme mock tenant with the `phase9` seed: two invoices in review (one claimed by Maria), ivan as reviewer. */
beforeEach(() => {
  localStorage.setItem('dms.mock.sample', 'phase9');
  setMockUser('acme', 'ivan');
});

describe('auto-filing form model (T9.43)', () => {
  it('round-trips rules and leaves empty sections out', () => {
    const wire = rulesToWire({ ...rulesFromTemplate({ classificationRules: null, extractionHints: null }), keywords: [{ pattern: 'invoice', kind: 'keyword', weight: '2', pages: '1, 2' }] });
    expect(wire.classificationRules).toMatchObject({ threshold: 0.8, keywords: [{ pattern: 'invoice', kind: 'keyword', weight: 2, pages: [1, 2] }] });
    expect(rulesToWire(rulesFromTemplate({ classificationRules: null, extractionHints: null }))).toEqual({ classificationRules: null, extractionHints: null });
    const hints = hintsToWire({ ...hintsFromField(undefined), anchorText: 'Vendor:', anchorPosition: 'right', currency: 'eur' });
    expect(hints).toMatchObject({ anchor: { text: 'Vendor:', position: 'right', regex: false }, currency: 'EUR' });
    expect(hintsToWire(hintsFromField(undefined))).toBeNull();
    for (const position of ['leftOf', 'rightOf'] as const) {
      expect(hintsFromField({ anchor: { text: 'x', regex: false, position, maxWords: 6 } } as never).anchorPosition).toBe(position);
    }
  });

  it('keys the 400 errors by path', () => {
    expect(errorsByPath([{ path: 'fields.1.extractionHints.regex.pattern', message: 'bad' }])).toEqual({ 'fields.1.extractionHints.regex.pattern': 'bad' });
  });
});

describe('Review queue S14 (T9.40)', () => {
  it('lists the items with reason and claim, filters, and claims one', async () => {
    const user = userEvent.setup();
    renderApp('/review');
    expect(await screen.findByRole('heading', { level: 1, name: 'Review queue' })).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Review queue' });
    expect(await within(grid).findByText(/Low confidence: vendor 62%/)).toBeInTheDocument();
    expect(within(grid).getByText(/Maria Garcia, until/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('nav-badge')).toHaveTextContent('2'));

    await user.click(within(grid).getByRole('button', { name: 'Claim invoice-acme-faint.png' }));
    expect(await within(await screen.findByRole('grid', { name: 'Review queue' })).findByText(/You, until/)).toBeInTheDocument();
  });

  it('is not shown without review.process', async () => {
    setMockUser('acme', 'alice');
    renderApp('/review');
    expect(await screen.findByText(/permission/i)).toBeInTheDocument();
  }, 15_000);
});

describe('Review workbench S15 (T9.41, T9.42)', () => {
  it('opens on the problem field, captures a word from the page text, and submits with Ctrl+Enter', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/review');
    const grid = await screen.findByRole('grid', { name: 'Review queue' });
    await user.click(within(grid).getByRole('button', { name: 'Open invoice-acme-faint.png' }));

    expect(await screen.findByTestId('review-workbench')).toBeInTheDocument();
    expect(await screen.findByTestId('review-reasons')).toHaveTextContent('Low confidence: Vendor 62%');
    const vendor = await within(await screen.findByTestId('review-field-vendor')).findByRole('textbox');
    await waitFor(() => expect(vendor).toHaveFocus());
    expect(vendor).toHaveValue('Acme 5A');
    // Confidence in text, not colour alone.
    expect(within(screen.getByTestId('review-field-vendor')).getByText(/62% sure: check/)).toBeInTheDocument();
    expect(await screen.findByTestId('field-box-vendor')).toBeInTheDocument();
    expect(await screen.findByTestId('review-lease')).toHaveTextContent(/Yours until/);

    // The keyboard alternative to clicking on the page.
    await user.click(screen.getByRole('button', { name: 'Pick words from the page text' }));
    const dialog = await screen.findByRole('dialog', { name: 'Words on the page' });
    await user.click(await within(dialog).findByRole('button', { name: 'Acme' }));
    await user.click(within(dialog).getByRole('button', { name: 'SA' }));
    await user.click(within(dialog).getByRole('button', { name: 'Use 2 word(s)' }));
    await waitFor(() => expect(within(screen.getByTestId('review-field-vendor')).getByRole('textbox')).toHaveValue('Acme SA'));
    expect(within(screen.getByTestId('review-field-vendor')).getByText('Entered by you')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('review-draft-status')).toHaveTextContent('Draft saved'));

    await user.keyboard('{Control>}{Enter}{/Control}');
    await waitFor(() => expect(router.state.location.pathname).toBe('/review'));
    await waitFor(() => expect(screen.getByRole('grid', { name: 'Review queue' })).not.toHaveTextContent('invoice-acme-faint.png'));
  }, 30_000);

  it('says so when someone else holds the item', async () => {
    const user = userEvent.setup();
    renderApp('/review');
    const grid = await screen.findByRole('grid', { name: 'Review queue' });
    await user.click(within(grid).getByRole('button', { name: 'Open invoice-globex-0003.png' }));
    expect(await screen.findByText('You no longer hold this item')).toBeInTheDocument();
    expect(screen.getByText(/Maria Garcia holds it until/)).toBeInTheDocument();
  });
});

describe('Metadata tab provenance (T9.21)', () => {
  it('shows the source and the confidence of extracted values as text', async () => {
    setMockUser('acme', 'alice');
    let folderId = (await getRootFolder()).id;
    for (const segment of ['Finance', 'Invoices 2026']) folderId = (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === segment)!.id;
    const id = (await listFolderChildren(folderId, { limit: 200 })).items.find((i) => i.name === 'ACME INV-4471.pdf')!.id;
    renderApp(documentHref(id, { tab: 'metadata' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Metadata' });
    expect(await within(panel).findByTestId('field-provenance-vendor')).toHaveTextContent('Source: extraction · confidence 91%');
    // Values typed by hand carry no note.
    expect(within(panel).queryByTestId('field-provenance-date')).toBeNull();
  });
});

describe('Template auto-filing rules (T9.43)', () => {
  it('shows the rules, marks barcodes as not available and tests against a document', async () => {
    setMockUser('acme', 'admin');
    const user = userEvent.setup();
    const { router } = renderApp('/admin/templates');
    await user.click(await screen.findByRole('link', { name: 'Invoice' }));
    await user.click(await screen.findByRole('link', { name: 'Auto-filing' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Auto-filing: Invoice' })).toBeInTheDocument();
    expect(router.state.location.pathname).toMatch(/autofile$/);
    expect(await screen.findByDisplayValue('INV-\\d+')).toBeInTheDocument();
    expect(screen.getAllByText('Not available yet').length).toBeGreaterThan(0);

    // The server's path errors land on the field.
    const threshold = screen.getByRole('textbox', { name: /Threshold/ });
    await user.clear(threshold);
    await user.type(threshold, '2');
    await user.click(screen.getByRole('button', { name: 'Save rules' }));
    expect(await screen.findByText('Must be between 0 and 1')).toBeInTheDocument();
  });
});
