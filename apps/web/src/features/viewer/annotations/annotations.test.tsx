import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { renderApp } from '../../../test/renderApp';
import { documentHref } from '../paths';

/** `dms.mock.sample=phase6`: ACME INV-4471.pdf, v1 and v2, a note and a rectangle already on v1 (alice is the author). */
const INVOICE = '0190f2a0-0000-7000-8000-d0c000000007';

function open(path: string) {
  localStorage.setItem('dms.mock.sample', 'phase6');
  return renderApp(path);
}

describe('annotations (T6.40, T6.41)', () => {
  it('older versions are read-only: the list shows their annotations without edit or delete, and no tools', async () => {
    open(documentHref(INVOICE, { version: 1, tab: 'annotations' }));
    const list = await screen.findByRole('list', { name: 'Annotations of this version' });
    await waitFor(() => expect(within(list).getAllByTestId('annotation-row')).toHaveLength(2));
    expect(screen.getByTestId('annotations-readonly')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: /^(Edit|Delete)/ })).toBeNull();
    expect(screen.queryByRole('toolbar', { name: 'Annotation tools' })).toBeNull();
  });

  it('on the current version alice adds a note from the keyboard, edits it, hides the type and deletes it', async () => {
    const user = userEvent.setup();
    open(documentHref(INVOICE, { tab: 'annotations' }));
    const tools = await screen.findByRole('toolbar', { name: 'Annotation tools' });
    expect(within(tools).getByRole('button', { name: 'Redact' })).toBeInTheDocument();
    expect(await screen.findByText('Redactions are applied in a later release')).toBeInTheDocument();
    expect(await screen.findByText('No annotations on this version.')).toBeInTheDocument();

    await user.click(within(tools).getByRole('button', { name: 'Note' }));
    await user.click(within(tools).getByRole('button', { name: 'Add to page 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add a note' });
    await user.type(within(dialog).getByRole('textbox', { name: 'Note' }), 'check VAT');
    await user.click(within(dialog).getByRole('button', { name: 'Add note' }));
    const row = await screen.findByTestId('annotation-row');
    expect(row).toHaveTextContent('check VAT');

    await user.click(within(row).getByRole('button', { name: 'Edit Note on page 1' }));
    const edit = await screen.findByRole('dialog', { name: 'Edit Note' });
    const text = within(edit).getByRole('textbox', { name: 'Note' });
    await user.clear(text);
    await user.type(text, 'VAT checked');
    await user.click(within(edit).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByTestId('annotation-row')).toHaveTextContent('VAT checked'));

    const show = screen.getByRole('group', { name: 'Show' });
    await user.click(within(show).getByText('Notes'));
    expect(within(show).getByRole('checkbox', { name: 'Notes' })).not.toBeChecked();
    expect(screen.getByTestId('annotation-row')).toHaveTextContent('(hidden)');

    await user.click(screen.getByRole('button', { name: 'Delete Note on page 1' }));
    await waitFor(() => expect(screen.queryByTestId('annotation-row')).toBeNull());
  });
});
