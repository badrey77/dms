import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  DynamicFieldsView,
  DynamicForm,
  formatFieldValue,
  fromDraft,
  toDraft,
  useDynamicForm,
  validateField,
  type DynamicField,
  type PrincipalOption,
  type WireValues,
} from './DynamicForm';

const invoice: DynamicField[] = [
  { key: 'invoiceNo', label: 'Invoice no', type: 'text', required: true, validation: { regex: 'INV-\\d+' } },
  { key: 'vendor', label: 'Vendor', type: 'text', description: 'Legal name' },
  { key: 'amount', label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } },
  { key: 'date', label: 'Date', type: 'date', required: true },
];

const allTypes: DynamicField[] = [
  { key: 'title', label: 'Title', type: 'text' },
  { key: 'notes', label: 'Notes', type: 'text', multiline: true },
  { key: 'qty', label: 'Quantity', type: 'number', validation: { min: 1, max: 10 } },
  { key: 'total', label: 'Total', type: 'money', validation: { currency: 'EUR' } },
  { key: 'due', label: 'Due', type: 'date' },
  { key: 'at', label: 'Received at', type: 'datetime' },
  { key: 'paid', label: 'Paid', type: 'boolean' },
  { key: 'status', label: 'Status', type: 'enum', validation: { enum: ['Open', 'Closed'] } },
  { key: 'labels', label: 'Labels', type: 'enum', multi: true, validation: { enum: ['A', 'B', 'C'] } },
  { key: 'cc', label: 'Cost centre', type: 'lookup', validation: { enum: ['CC-1', 'CC-2'] } },
  { key: 'owner', label: 'Owner', type: 'user' },
  { key: 'old', label: 'Old', type: 'text', retired: true },
];

const people: PrincipalOption[] = [
  { id: 'u1', displayName: 'Alice Martin', secondary: 'alice@acme.test' },
  { id: 'u2', displayName: 'Bob Brown' },
];

function Harness({
  fields,
  initial,
  onSubmit,
  serverErrors,
}: {
  fields: DynamicField[];
  initial?: WireValues;
  onSubmit: (v: WireValues) => void;
  serverErrors?: Record<string, string>;
}) {
  const form = useDynamicForm({ fields, initialValues: initial });
  const { setServerErrors } = form;
  useEffect(() => {
    if (serverErrors) setServerErrors(serverErrors);
  }, [serverErrors, setServerErrors]);
  return (
    <DynamicForm form={form} onSubmit={onSubmit} aria-label="Metadata" searchPrincipals={async (q) => people.filter((p) => p.displayName.toLowerCase().includes(q.toLowerCase()))}>
      <button type="submit">Save</button>
    </DynamicForm>
  );
}

describe('conversions and validation', () => {
  it('round-trips every type between wire and draft', () => {
    const money = allTypes.find((f) => f.key === 'total')!;
    expect(fromDraft(money, toDraft(money, { amount: '1240.50', currency: 'EUR' }))).toEqual({ amount: '1240.50', currency: 'EUR' });
    expect(fromDraft(money, { amount: '1 240,50', currency: 'EUR' })).toEqual({ amount: '1240.50', currency: 'EUR' });
    const qty = allTypes.find((f) => f.key === 'qty')!;
    expect(fromDraft(qty, '3,5')).toBe(3.5);
    expect(fromDraft(qty, '')).toBeNull();
    const at = allTypes.find((f) => f.key === 'at')!;
    expect(fromDraft(at, toDraft(at, '2026-11-02T09:30:00.000Z'))).toBe('2026-11-02T09:30:00.000Z');
    const labels = allTypes.find((f) => f.key === 'labels')!;
    expect(toDraft(labels, 'A')).toEqual(['A']);
    expect(fromDraft(labels, [])).toBeNull();
    const paid = allTypes.find((f) => f.key === 'paid')!;
    expect(toDraft(paid, null)).toBe(false);
    const owner = allTypes.find((f) => f.key === 'owner')!;
    expect(fromDraft(owner, toDraft(owner, { id: 'u1', displayName: 'Alice Martin' }))).toEqual({ id: 'u1', displayName: 'Alice Martin' });
  });

  it('checks required, regex, number and min/max from the definition', () => {
    expect(validateField(invoice[0]!, '')).toBe('Invoice no is required.');
    expect(validateField(invoice[0]!, '4471')).toMatch(/expected format/);
    expect(validateField(invoice[0]!, 'INV-4471')).toBeNull();
    // The pattern is anchored: a match inside the value is not enough.
    expect(validateField(invoice[0]!, 'xINV-1')).not.toBeNull();
    expect(validateField(invoice[2]!, { amount: '12a', currency: 'EUR' })).toMatch(/amount/);
    expect(validateField(invoice[2]!, { amount: '-1', currency: 'EUR' })).toBe('Amount must be at least 0.');
    const qty = allTypes.find((f) => f.key === 'qty')!;
    expect(validateField(qty, '11')).toBe('Quantity must be at most 10.');
    expect(validateField(qty, 'x')).toBe('Quantity must be a number.');
    expect(validateField({ key: 'r', label: 'R', type: 'text', validation: { regex: '(' } }, 'any')).toBeNull();
    expect(validateField(allTypes.find((f) => f.key === 'old')!, '')).toBeNull();
  });

  it('formats values for the read view', () => {
    expect(formatFieldValue({ type: 'money' }, { amount: '1240.5', currency: 'EUR' }, 'en')).toBe('€1,240.50');
    expect(formatFieldValue({ type: 'date' }, '2026-11-02', 'en')).toBe('Nov 2, 2026');
    expect(formatFieldValue({ type: 'boolean' }, true, 'en')).toBe('Yes');
    expect(formatFieldValue({ type: 'enum' }, ['A', 'B'], 'en')).toBe('A, B');
    expect(formatFieldValue({ type: 'user' }, { id: 'u1', displayName: 'Alice Martin' }, 'en')).toBe('Alice Martin');
    expect(formatFieldValue(null, null, 'en')).toBe('—');
  });
});

describe('DynamicForm', () => {
  it('renders a labelled control for every field type (retired fields hidden)', () => {
    render(<Harness fields={allTypes} onSubmit={vi.fn()} />);
    expect(screen.getByRole('textbox', { name: 'Title' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Notes' }).tagName).toBe('TEXTAREA');
    expect(screen.getByRole('textbox', { name: 'Quantity' })).toHaveAttribute('inputmode', 'decimal');
    expect(screen.getByRole('textbox', { name: 'Total' })).toHaveAccessibleDescription('EUR');
    expect(screen.getByLabelText('Due')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Received at')).toHaveAttribute('type', 'datetime-local');
    expect(screen.getByRole('checkbox', { name: 'Paid' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Status' }).tagName).toBe('SELECT');
    expect(within(screen.getByRole('group', { name: 'Labels' })).getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByRole('combobox', { name: 'Cost centre' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Owner' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Old')).not.toBeInTheDocument();
  });

  it('shows an inline error on blur, linked by aria-describedby, and clears it once fixed', async () => {
    const user = userEvent.setup();
    render(<Harness fields={invoice} onSubmit={vi.fn()} />);
    const no = screen.getByRole('textbox', { name: /Invoice no/ });
    expect(no).toHaveAttribute('aria-required', 'true');
    await user.type(no, '4471');
    await user.tab();
    expect(no).toHaveAttribute('aria-invalid', 'true');
    expect(no).toHaveAccessibleDescription('Invoice no does not match the expected format (INV-\\d+).');
    await user.clear(no);
    await user.type(no, 'INV-4471');
    expect(no).not.toHaveAttribute('aria-invalid');
    expect(screen.getByRole('textbox', { name: 'Vendor' })).toHaveAccessibleDescription('Legal name');
  });

  it('blocks submit with an error summary that takes focus and links to the fields', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness fields={invoice} onSubmit={onSubmit} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    const summary = screen.getByRole('heading', { name: 'There are 2 problems' }).parentElement!;
    expect(summary).toHaveFocus();
    await user.click(within(summary).getByRole('link', { name: 'Date is required.' }));
    expect(screen.getByLabelText(/^Date/)).toHaveFocus();
  });

  it('submits wire values when valid (keyboard only)', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness fields={invoice} onSubmit={onSubmit} />);
    await user.tab();
    await user.keyboard('INV-4471');
    await user.tab();
    await user.keyboard('Acme SA');
    await user.tab();
    await user.keyboard('1240,50');
    await user.type(screen.getByLabelText(/^Date/), '2026-11-02');
    await user.keyboard('{Enter}');
    expect(onSubmit).toHaveBeenCalledWith({
      invoiceNo: 'INV-4471',
      vendor: 'Acme SA',
      amount: { amount: '1240.50', currency: 'EUR' },
      date: '2026-11-02',
    });
  });

  it('maps server (422) errors onto the fields', async () => {
    render(<Harness fields={invoice} initial={{ invoiceNo: 'INV-1', date: '2026-01-01' }} onSubmit={vi.fn()} serverErrors={{ invoiceNo: 'Invoice no is already used.' }} />);
    const no = await screen.findByRole('textbox', { name: /Invoice no/ });
    expect(no).toHaveAttribute('aria-invalid', 'true');
    expect(no).toHaveAccessibleDescription('Invoice no is already used.');
    expect(screen.getByRole('heading', { name: 'There is 1 problem' })).toBeInTheDocument();
  });

  it('picks users and multi-select values', async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Harness fields={allTypes.filter((f) => ['labels', 'owner', 'paid', 'status'].includes(f.key))} onSubmit={onSubmit} />);
    await user.click(screen.getByRole('checkbox', { name: 'B' }));
    await user.click(screen.getByRole('checkbox', { name: 'Paid' }));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Status' }), 'Closed');
    await user.type(screen.getByRole('combobox', { name: 'Owner' }), 'ali');
    await user.click(await screen.findByRole('option', { name: /Alice Martin/ }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ labels: ['B'], owner: { id: 'u1', displayName: 'Alice Martin' }, paid: true, status: 'Closed' }),
    );
  });
});

describe('DynamicFieldsView', () => {
  it('lists the values, with retired fields that still hold one', () => {
    render(<DynamicFieldsView fields={allTypes} values={{ title: 'Hello', old: 'kept', total: { amount: '10', currency: 'EUR' } }} locale="en" />);
    expect(screen.getByText('Hello')).toBeInTheDocument();
    expect(screen.getByText('€10.00')).toBeInTheDocument();
    expect(screen.getByText('(retired)')).toBeInTheDocument();
    expect(screen.getByText('kept')).toBeInTheDocument();
  });
});
