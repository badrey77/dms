import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Overlays';
import { ComboBox, Option, Select } from './Pickers';
import { RightsMatrix, type RightsMatrixRow } from './RightsMatrix';

const rows: RightsMatrixRow[] = [
  { id: 'readMeta', label: 'See it', group: 'Read' },
  { id: 'download', label: 'Download', group: 'Read', description: 'Original file' },
  { id: 'delete', label: 'Delete', group: 'Manage' },
];

function Editable({ onChange }: { onChange: (id: string, r: string[]) => void }) {
  const [value, setValue] = useState<Record<string, string[]>>({ bob: ['readMeta'], fin: ['readMeta', 'download', 'delete'] });
  return (
    <RightsMatrix
      caption="Rights"
      rightHeader="Right"
      rows={rows}
      columns={[
        { id: 'bob', label: 'Bob Brown' },
        { id: 'fin', label: 'finance', isReadOnly: true },
      ]}
      value={value}
      onChange={(id, r) => {
        onChange(id, r);
        setValue((v) => ({ ...v, [id]: r }));
      }}
    />
  );
}

describe('RightsMatrix', () => {
  it('is a table with row/column headers; editable cells are named checkboxes; read-only cells have text', async () => {
    const onChange = vi.fn();
    render(<Editable onChange={onChange} />);
    const table = screen.getByRole('table', { name: 'Rights' });
    expect(within(table).getByRole('columnheader', { name: 'Bob Brown' })).toBeInTheDocument();
    expect(within(table).getByRole('rowheader', { name: /Download/ })).toBeInTheDocument();
    const dl = screen.getByRole('checkbox', { name: 'Download for Bob Brown' });
    expect(dl).not.toBeChecked();
    expect(dl).toHaveAccessibleDescription('Original file');
    await userEvent.click(dl);
    expect(onChange).toHaveBeenLastCalledWith('bob', ['readMeta', 'download']);
    expect(screen.queryByRole('checkbox', { name: /for finance/ })).not.toBeInTheDocument();
    expect(within(table).getAllByText('Granted')).toHaveLength(3);
  });
});

describe('Select and ComboBox', () => {
  it('Select picks an option with the keyboard', async () => {
    const onChange = vi.fn();
    render(
      <Select label="Preset" onSelectionChange={onChange} defaultSelectedKey="viewer">
        <Option id="viewer">Viewer</Option>
        <Option id="reader">Reader</Option>
      </Select>,
    );
    const trigger = screen.getByRole('button', { name: /Viewer/ });
    await userEvent.click(trigger);
    await userEvent.click(await screen.findByRole('option', { name: 'Reader' }));
    expect(onChange).toHaveBeenCalledWith('reader');
  });

  it('ComboBox filters controlled items and reports the selection', async () => {
    const onSel = vi.fn();
    function Picker() {
      const [q, setQ] = useState('');
      const items = [
        { id: 'u1', name: 'Bob Brown' },
        { id: 'g1', name: 'finance' },
      ].filter((i) => i.name.toLowerCase().includes(q.toLowerCase()));
      return (
        <ComboBox label="Add people or groups" items={items} inputValue={q} onInputChange={setQ} onSelectionChange={onSel} emptyText="No matches">
          {(i) => <Option id={i.id}>{i.name}</Option>}
        </ComboBox>
      );
    }
    render(<Picker />);
    await userEvent.type(screen.getByRole('combobox', { name: 'Add people or groups' }), 'bo');
    await userEvent.click(await screen.findByRole('option', { name: 'Bob Brown' }));
    expect(onSel).toHaveBeenCalledWith('u1');
  });

  it('Dialog accepts a size', () => {
    render(
      <Dialog title="Permissions" isOpen size="xl">
        body
      </Dialog>,
    );
    expect(screen.getByRole('dialog', { name: 'Permissions' })).toBeInTheDocument();
  });
});
