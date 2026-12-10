import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from './Button';
import { EmptyState, ErrorState } from './EmptyState';
import { Avatar, Banner, KeyValueList, Progress, Skeleton, Spinner, StatusPill, ZonePill } from './Feedback';
import { ToastProvider, useToast } from './Toast';

const meta = { title: 'Feedback' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const EmptyFolder: Story = {
  render: () => <EmptyState title="This folder is empty" description="Documents and folders you add here will appear in this list." />,
};

export const EmptyZone: Story = {
  render: () => (
    <EmptyState
      appearance="zone"
      title="Drop files to upload"
      description="Or choose files from your computer."
      actions={<Button variant="primary">Choose files</Button>}
    />
  ),
};

export const WorkspaceNotFound: Story = {
  render: () => (
    <ErrorState
      headingLevel={1}
      icon="building"
      title="Workspace not found"
      description="There is no workspace at this address. Check the URL or ask your administrator."
      code="TENANT_NOT_FOUND"
    />
  ),
};

export const Banners: Story = {
  render: () => (
    <div className="flex flex-col gap-3">
      <Banner tone="info" title="Heads up">Informational message.</Banner>
      <Banner tone="success" title="Saved">Your changes were saved.</Banner>
      <Banner tone="warning" title="Your session expires in 2 minutes" actions={<Button>Stay signed in</Button>} />
      <Banner tone="danger" title="Upload failed" role="alert">The file is larger than the allowed size.</Banner>
    </div>
  ),
};

export const Pills: Story = {
  render: () => (
    <div className="flex flex-wrap gap-2">
      <StatusPill>Draft</StatusPill>
      <StatusPill tone="primary">Active</StatusPill>
      <StatusPill tone="pipeline">Processing: OCR</StatusPill>
      <StatusPill tone="records" icon="lock">Legal hold</StatusPill>
      <StatusPill tone="success" icon="check">Approved</StatusPill>
      <StatusPill tone="warning" icon="alert">SLA at risk</StatusPill>
      <StatusPill tone="danger">Overdue</StatusPill>
      <ZonePill zone="review">Review</ZonePill>
      <ZonePill zone="records">Records</ZonePill>
      <ZonePill zone="admin">Admin</ZonePill>
    </div>
  ),
};

export const Misc: Story = {
  render: () => (
    <div className="flex flex-col gap-4 w-96">
      <div className="flex items-center gap-2">
        <Avatar name="Alice Martin" /> <Avatar name="Gina Rossi" size="md" /> <Spinner label="Loading" />
      </div>
      <Skeleton lines={3} />
      <KeyValueList
        items={[
          { key: 't', label: 'Type', value: 'Invoice' },
          { key: 'v', label: 'Vendor', value: 'Acme SA' },
        ]}
      />
    </div>
  ),
};

export const ProgressBars: Story = {
  render: () => (
    <div className="flex flex-col gap-4 w-96">
      <Progress label="invoice-acme.pdf" value={42} />
      <Progress label="scan-receipt.png" valueLabel="Processing: normalize" tone="pipeline" />
      <Progress label="invoice-acme-v2.pdf" value={100} valueLabel="Done" tone="success" />
      <Progress label="eicar.pdf" value={100} valueLabel="Failed: malware detected" tone="danger" />
    </div>
  ),
};

function ToastDemo() {
  const { toast } = useToast();
  return (
    <div className="flex gap-2">
      <Button onPress={() => toast({ tone: 'success', title: 'Folder created' })}>Success toast</Button>
      <Button onPress={() => toast({ tone: 'danger', title: 'Could not move', description: 'You do not have permission.' })}>
        Error toast
      </Button>
    </div>
  );
}

export const Toasts: Story = {
  render: () => (
    <ToastProvider>
      <ToastDemo />
    </ToastProvider>
  ),
};
