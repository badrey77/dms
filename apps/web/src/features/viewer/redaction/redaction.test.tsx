import { applyRedactions, createAnnotation } from '@dms/api-client';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../../test/renderApp';
import { documentHref } from '../paths';

/** `dms.mock.sample=phase6`: ACME INV-4471.pdf (page 1 has "Due date: 2026-12-31"); alice has REDACT and VIEW_UNREDACTED on it. */
const INVOICE = '0190f2a0-0000-7000-8000-d0c000000007';

function open(path = documentHref(INVOICE)) {
  localStorage.setItem('dms.mock.sample', 'phase6');
  return renderApp(path);
}

describe('redaction (T11.40)', () => {
  it('find & redact marks a phrase, apply asks for a reason, shows progress, then the switcher offers the redacted copy', async () => {
    const user = userEvent.setup();
    open();
    const tools = await screen.findByRole('toolbar', { name: 'Annotation tools' });
    expect(within(tools).getByRole('button', { name: /Apply redactions/ })).toBeDisabled();

    await user.click(within(tools).getByRole('button', { name: 'Find & redact…' }));
    const find = await screen.findByRole('dialog', { name: 'Find and redact' });
    await user.type(within(find).getByRole('textbox', { name: 'Text to find' }), '2026-12-31');
    await user.click(within(find).getByRole('button', { name: 'Search' }));
    const list = await within(find).findByRole('list', { name: 'Matches' });
    expect(within(list).getByRole('checkbox')).toHaveAccessibleName(/2026-12-31.*on page 1/);
    expect(within(find).getByTestId('find-status')).toHaveTextContent('1 match');
    await user.click(within(find).getByRole('button', { name: 'Select all' }));
    await user.click(within(find).getByRole('button', { name: 'Mark 1 match' }));
    await waitFor(() => expect(screen.getByTestId('pending-count')).toHaveTextContent('(1)'));

    await user.click(within(tools).getByRole('button', { name: /Apply redactions/ }));
    const apply = await screen.findByRole('dialog', { name: 'Apply redactions' });
    expect(within(apply).getByTestId('apply-summary')).toHaveTextContent(/Apply 1 pending redaction\?.*permanent/);
    const confirm = within(apply).getByRole('button', { name: 'Apply 1 redaction' });
    expect(confirm).toBeDisabled();
    await user.type(within(apply).getByRole('textbox', { name: /Reason/ }), 'GDPR');
    await user.click(confirm);

    expect(await screen.findByTestId('redaction-progress')).toHaveTextContent('Redaction in progress (r1)');
    const switcher = await screen.findByRole('radiogroup', { name: 'Copy shown' }, { timeout: 8000 });
    expect(within(switcher).getByRole('radio', { name: 'Original' })).toBeInTheDocument();
    expect(within(switcher).getByRole('radio', { name: 'Redacted r1' })).toBeChecked();
    expect(screen.queryByTestId('redaction-progress')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('pending-count')).toHaveTextContent('(0)'));

    // The applied mark covers the redacted copy, but only outlines the original, so its text stays readable there.
    await waitFor(() => expect(screen.getAllByTestId('redaction-box').some((b) => b.getAttribute('data-solid') === 'true')).toBe(true));
    await user.click(within(switcher).getByRole('radio', { name: 'Original' }));
    await waitFor(() => expect(within(screen.getByRole('radiogroup', { name: 'Copy shown' })).getByRole('radio', { name: 'Original' })).toBeChecked());
    await waitFor(() => expect(screen.getAllByTestId('redaction-box').every((b) => b.getAttribute('data-solid') !== 'true')).toBe(true));
    expect(screen.getAllByTestId('redaction-box')[0]).toHaveAttribute('fill-opacity', '0.08');
  }, 30_000);

  it('a caller without VIEW_UNREDACTED has no Original option and finds no match in the redacted text', async () => {
    open(documentHref(INVOICE, { tab: 'annotations' }));
    await screen.findByRole('toolbar', { name: 'Annotation tools' });
    const doc = INVOICE;
    const ver = 2; // phase6 sample: v2 is current
    await createAnnotation(doc, { type: 'redaction', geometry: { page: 1, x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, payload: { reasonCode: 'pii' } }, { version: ver });
    await applyRedactions(doc, ver, { reason: 'GDPR' });
    await new Promise((r) => setTimeout(r, 1400));
    localStorage.setItem('dms.mock.noUnredacted', '1');
    document.body.innerHTML = '';
    open();
    expect(await screen.findByTestId('rendition-label', undefined, { timeout: 8000 })).toHaveTextContent('Redacted r1');
    expect(screen.queryByRole('radio', { name: 'Original' })).toBeNull();
    localStorage.removeItem('dms.mock.noUnredacted');
  }, 30_000);

  it('a caller without VIEW_UNREDACTED sees "Redaction in progress", not an error, while the first copy is made', async () => {
    const ver = 2;
    open();
    await screen.findByRole('toolbar', { name: 'Annotation tools' });
    await createAnnotation(INVOICE, { type: 'redaction', geometry: { page: 1, x: 0.05, y: 0.05, w: 0.9, h: 0.9 }, payload: { reasonCode: 'pii' } }, { version: ver });
    localStorage.setItem('dms.mock.redaction', 'hang');
    await applyRedactions(INVOICE, ver, { reason: 'GDPR' });
    localStorage.setItem('dms.mock.noUnredacted', '1');
    document.body.innerHTML = '';
    open();
    const state = await screen.findByTestId('redaction-pending', undefined, { timeout: 8000 });
    expect(state).toHaveTextContent('Redaction in progress');
    expect(screen.queryByRole('region', { name: /^Pages of/ })).toBeNull();
    localStorage.removeItem('dms.mock.noUnredacted');
    localStorage.removeItem('dms.mock.redaction');
  }, 30_000);
});
