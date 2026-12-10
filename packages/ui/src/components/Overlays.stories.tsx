import type { Meta, StoryObj } from '@storybook/react-vite';
import { DialogTrigger } from 'react-aria-components';
import { Button, IconButton } from './Button';
import { Checkbox, TextAreaField, TextField } from './Forms';
import { Icon } from './Icon';
import { AlertDialog, Dialog, Menu, MenuItem, MenuSeparator, Tooltip } from './Overlays';

const meta = { title: 'Overlays & forms' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const UserMenu: Story = {
  render: () => (
    <Menu
      aria-label="Account"
      trigger={<Button variant="ghost">Alice Martin</Button>}
      header={
        <>
          <p className="m-0 font-semibold text-ink">Alice Martin</p>
          <p className="m-0 text-muted">alice@acme.test</p>
        </>
      }
    >
      <MenuItem id="prefs">Preferences</MenuItem>
      <MenuSeparator />
      <MenuItem id="logout">Sign out</MenuItem>
    </Menu>
  ),
};

export const TooltipOnIconButton: Story = {
  render: () => (
    <Tooltip content="Close panel">
      <IconButton aria-label="Close panel">
        <Icon name="close" />
      </IconButton>
    </Tooltip>
  ),
};

export const DialogForm: Story = {
  render: () => (
    <DialogTrigger>
      <Button variant="primary">New folder</Button>
      <Dialog
        title="New folder"
        actions={(close) => (
          <>
            <Button onPress={close}>Cancel</Button>
            <Button variant="primary" onPress={close}>
              Create
            </Button>
          </>
        )}
      >
        <TextField label="Name" description="Up to 255 characters." />
      </Dialog>
    </DialogTrigger>
  ),
};

export const ConfirmDelete: Story = {
  render: () => (
    <DialogTrigger>
      <Button variant="danger">Delete</Button>
      <AlertDialog
        title="Delete folder?"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        destructive
        onConfirm={() => undefined}
      >
        The folder moves to the trash.
      </AlertDialog>
    </DialogTrigger>
  ),
};

export const Fields: Story = {
  render: () => (
    <div className="flex flex-col gap-4 w-80">
      <TextField label="Invoice number" placeholder="INV-0000" />
      <TextField label="Vendor" isInvalid errorMessage="Vendor is required." />
      <TextAreaField label="Version comment" description="Optional. Shown in the Versions tab." />
      <Checkbox defaultSelected>Include subfolders</Checkbox>
    </div>
  ),
};
