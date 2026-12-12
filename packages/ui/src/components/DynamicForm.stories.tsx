import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button } from './Button';
import { DynamicFieldsView, DynamicForm, useDynamicForm, type DynamicField, type PrincipalOption, type WireValues } from './DynamicForm';

const meta = { title: 'Forms/DynamicForm' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const people: PrincipalOption[] = [
  { id: 'u1', displayName: 'Alice Martin', secondary: 'alice@acme.test' },
  { id: 'u2', displayName: 'Bob Brown', secondary: 'bob@acme.test' },
  { id: 'u3', displayName: 'Maria Lopez', secondary: 'maria@acme.test' },
];
const searchPrincipals = async (q: string) => people.filter((p) => p.displayName.toLowerCase().includes(q.toLowerCase()));

function Playground({ fields, initial, serverErrors }: { fields: DynamicField[]; initial?: WireValues; serverErrors?: Record<string, string> }) {
  const form = useDynamicForm({ fields, initialValues: initial });
  const [saved, setSaved] = useState<WireValues | null>(null);
  return (
    <div className="max-w-xl flex flex-col gap-6">
      <DynamicForm form={form} onSubmit={setSaved} aria-label="Metadata" searchPrincipals={searchPrincipals}>
        <div className="flex gap-2">
          <Button type="submit" variant="primary">
            Save
          </Button>
          <Button onPress={() => form.reset()}>Reset</Button>
          {serverErrors && <Button onPress={() => form.setServerErrors(serverErrors)}>Simulate 422</Button>}
        </div>
      </DynamicForm>
      {saved && <pre className="text-xs bg-canvas p-2">{JSON.stringify(saved, null, 2)}</pre>}
    </div>
  );
}

const one = (field: DynamicField, initial?: WireValues): Story => ({ render: () => <Playground fields={[field]} initial={initial} /> });

export const TextField = one({ key: 'title', label: 'Title', type: 'text', description: 'Shown in lists' });
export const TextRequiredWithPattern = one({ key: 'invoiceNo', label: 'Invoice no', type: 'text', required: true, validation: { regex: 'INV-\\d+' } });
export const LongText = one({ key: 'notes', label: 'Notes', type: 'text', multiline: true });
export const NumberWithRange = one({ key: 'qty', label: 'Quantity', type: 'number', validation: { min: 1, max: 10 } });
export const Money = one({ key: 'amount', label: 'Amount', type: 'money', validation: { currency: 'EUR', min: 0 } }, { amount: { amount: '1240.50', currency: 'EUR' } });
export const DateField = one({ key: 'date', label: 'Date', type: 'date', required: true });
export const DateTime = one({ key: 'receivedAt', label: 'Received at', type: 'datetime' });
export const BooleanField = one({ key: 'paid', label: 'Paid', type: 'boolean', description: 'Ticked once the payment cleared' });
export const SingleSelect = one({ key: 'status', label: 'Status', type: 'enum', validation: { enum: ['Open', 'Approved', 'Rejected'] } });
export const MultiSelect = one({ key: 'labels', label: 'Departments', type: 'enum', multi: true, required: true, validation: { enum: ['Finance', 'HR', 'Legal'] } });
export const Lookup = one({ key: 'costCentre', label: 'Cost centre', type: 'lookup', validation: { enum: ['CC-100', 'CC-200', 'CC-300'] } });
export const UserReference = one({ key: 'owner', label: 'Owner', type: 'user', required: true });
export const MultiUserReference = one({ key: 'reviewers', label: 'Reviewers', type: 'user', multi: true }, { reviewers: [people[1]!] });

const invoice: DynamicField[] = [
  { key: 'invoiceNo', label: 'Invoice no', type: 'text', required: true, validation: { regex: 'INV-\\d+' } },
  { key: 'vendor', label: 'Vendor', type: 'text' },
  { key: 'amount', label: 'Amount', type: 'money', validation: { currency: 'EUR' } },
  { key: 'date', label: 'Date', type: 'date', required: true },
];

/** The Phase 4 demo template; "Simulate 422" shows server errors mapped onto the fields. */
export const InvoiceWithServerErrors: Story = {
  render: () => <Playground fields={invoice} initial={{ invoiceNo: 'INV-4471' }} serverErrors={{ invoiceNo: 'Invoice no is already used by ACME INV-4470.', date: 'Date is required.' }} />,
};

export const ReadView: Story = {
  render: () => (
    <DynamicFieldsView
      locale="en"
      fields={[...invoice, { key: 'old', label: 'Old ref', type: 'text', retired: true }]}
      values={{ invoiceNo: 'INV-4471', vendor: 'ACME SA', amount: { amount: '1240.5', currency: 'EUR' }, date: '2026-11-02', old: 'A-1' }}
    />
  ),
};
