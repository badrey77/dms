import type { Meta, StoryObj } from '@storybook/react-vite';
import { Breadcrumbs } from './Breadcrumbs';
import { Tab, TabList, TabPanel, Tabs } from './Forms';
import { Tree, TreeItem } from './Tree';

const meta = { title: 'Navigation' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const BreadcrumbTrail: Story = {
  render: () => (
    <Breadcrumbs
      items={[
        { id: 'root', label: 'Acme Corp', href: '#root' },
        { id: 'fin', label: 'Finance', href: '#fin' },
        { id: 'inv', label: 'Invoices', href: '#inv' },
        { id: '2026', label: '2026' },
      ]}
    />
  ),
};

export const RootOnly: Story = { render: () => <Breadcrumbs items={[{ id: 'root', label: 'Acme Corp' }]} /> };

export const FolderTree: Story = {
  render: () => (
    <div className="w-72 bg-surface p-2">
      <Tree aria-label="Folders" defaultExpandedKeys={['root', 'fin']} selectionMode="single" defaultSelectedKeys={['inv']}>
        <TreeItem id="root" title="Acme Corp">
          <TreeItem id="fin" title="Finance">
            <TreeItem id="inv" title="Invoices" isCurrent />
            <TreeItem id="po" title="Purchase orders" />
          </TreeItem>
          <TreeItem id="hr" title="HR" hasChildItems isLoading loadingLabel="Loading HR" />
          <TreeItem id="legal" title="Legal" />
        </TreeItem>
      </Tree>
    </div>
  ),
};

export const TabsExample: Story = {
  render: () => (
    <Tabs>
      <TabList aria-label="Document panels">
        <Tab id="info">Info</Tab>
        <Tab id="meta">Metadata</Tab>
        <Tab id="versions">Versions</Tab>
      </TabList>
      <TabPanel id="info">Info panel</TabPanel>
      <TabPanel id="meta">Metadata panel</TabPanel>
      <TabPanel id="versions">Versions panel</TabPanel>
    </Tabs>
  ),
};
