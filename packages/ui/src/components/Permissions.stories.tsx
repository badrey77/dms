import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button, IconButton } from './Button';
import { Icon } from './Icon';
import { ComboBox, Option, Select } from './Pickers';
import { RightsMatrix, type RightsMatrixRow } from './RightsMatrix';

const meta = { title: 'Permissions (Phase 2)' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const RIGHTS: RightsMatrixRow[] = [
  { id: 'readMeta', label: 'See in lists', group: 'Read' },
  { id: 'readContent', label: 'View pages', group: 'Read' },
  { id: 'download', label: 'Download', group: 'Read' },
  { id: 'annotate', label: 'Annotate', group: 'Edit' },
  { id: 'editMeta', label: 'Edit name and metadata', group: 'Edit' },
  { id: 'editContent', label: 'Check out / new versions', group: 'Edit' },
  { id: 'create', label: 'Add items', group: 'Edit' },
  { id: 'delete', label: 'Delete', group: 'Manage' },
  { id: 'manageAcl', label: 'Change permissions', group: 'Manage' },
  { id: 'viewUnredacted', label: 'View unredacted', group: 'Manage' },
  { id: 'redact', label: 'Redact', group: 'Manage' },
  { id: 'startWorkflow', label: 'Start workflows', group: 'Manage' },
  { id: 'manageRecords', label: 'Manage records', group: 'Manage' },
];
const ALL = RIGHTS.map((r) => r.id);

export const EditableMatrix: Story = {
  render: function Render() {
    const [value, setValue] = useState<Record<string, string[]>>({
      'group:finance': ALL,
      'user:bob': ['readMeta', 'readContent', 'download'],
    });
    return (
      <RightsMatrix
        caption="Who can do what"
        rightHeader="Right"
        rows={RIGHTS}
        columns={[
          { id: 'group:finance', label: 'finance' },
          {
            id: 'user:bob',
            label: 'Bob Brown',
            header: (
              <span className="flex items-center gap-1">
                Bob Brown
                <IconButton aria-label="Remove Bob Brown">
                  <Icon name="close" />
                </IconButton>
              </span>
            ),
          },
        ]}
        value={value}
        onChange={(id, rights) => setValue((v) => ({ ...v, [id]: rights }))}
      />
    );
  },
};

export const InheritedReadOnly: Story = {
  render: () => (
    <RightsMatrix
      caption="Inherited from Finance"
      rightHeader="Right"
      rows={RIGHTS}
      isReadOnly
      columns={[
        { id: 'group:finance', label: 'finance' },
        { id: 'role:admin', label: 'Administrator' },
      ]}
      value={{ 'group:finance': ALL, 'role:admin': ALL }}
    />
  ),
};

export const PresetSelect: Story = {
  render: () => (
    <Select label="Preset for Bob Brown" defaultSelectedKey="reader">
      <Option id="viewer">Viewer</Option>
      <Option id="reader">Reader</Option>
      <Option id="contributor">Contributor</Option>
      <Option id="editor">Editor</Option>
      <Option id="owner">Owner</Option>
      <Option id="custom" isDisabled>
        Custom
      </Option>
    </Select>
  ),
};

export const PrincipalComboBox: Story = {
  render: function Render() {
    const all = [
      { id: 'u-bob', name: 'Bob Brown (bob@acme.test)' },
      { id: 'g-hr', name: 'hr (group)' },
      { id: 'r-auditor', name: 'Auditor (role)' },
    ];
    const [q, setQ] = useState('');
    const items = all.filter((i) => i.name.toLowerCase().includes(q.toLowerCase()));
    return (
      <div className="flex items-end gap-2 max-w-md">
        <ComboBox label="Add people, groups or roles" items={items} inputValue={q} onInputChange={setQ} emptyText="No matches" className="flex-1">
          {(i) => <Option id={i.id}>{i.name}</Option>}
        </ComboBox>
        <Button>Add</Button>
      </div>
    );
  },
};
