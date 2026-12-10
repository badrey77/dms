import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Breadcrumbs } from './Breadcrumbs';
import { Button, IconButton } from './Button';
import { EmptyState, ErrorState } from './EmptyState';
import { Progress } from './Feedback';
import { TextAreaField } from './Forms';
import { Icon } from './Icon';
import { Menu, MenuItem } from './Overlays';
import { ToastProvider, useToast } from './Toast';
import { Tree, TreeItem } from './Tree';

describe('Button', () => {
  it('fires onPress with mouse and keyboard', async () => {
    const onPress = vi.fn();
    render(<Button onPress={onPress}>Save</Button>);
    const btn = screen.getByRole('button', { name: 'Save' });
    await userEvent.click(btn);
    btn.focus();
    await userEvent.keyboard('{Enter}');
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it('does not fire when disabled', async () => {
    const onPress = vi.fn();
    render(
      <Button onPress={onPress} isDisabled>
        Save
      </Button>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onPress).not.toHaveBeenCalled();
  });

  it('icon buttons have an accessible name', () => {
    render(
      <IconButton aria-label="Close">
        <Icon name="close" />
      </IconButton>,
    );
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });
});

describe('Breadcrumbs', () => {
  it('renders a nav landmark with the last item as current page', () => {
    render(
      <Breadcrumbs
        aria-label="Folder path"
        items={[
          { id: 'r', label: 'Acme Corp', href: '/browse/r' },
          { id: 'f', label: 'Finance' },
        ]}
      />,
    );
    const nav = screen.getByRole('navigation', { name: 'Folder path' });
    expect(nav).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Acme Corp' })).toHaveAttribute('href', '/browse/r');
    expect(screen.getByText('Finance').closest('[aria-current="page"]')).not.toBeNull();
  });
});

describe('EmptyState / ErrorState', () => {
  it('renders title as heading at the requested level', () => {
    render(<EmptyState title="This folder is empty" headingLevel={2} />);
    expect(screen.getByRole('heading', { level: 2, name: 'This folder is empty' })).toBeInTheDocument();
  });

  it('shows the error code', () => {
    render(<ErrorState headingLevel={1} title="Workspace not found" code="TENANT_NOT_FOUND" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Workspace not found' })).toBeInTheDocument();
    expect(screen.getByText('TENANT_NOT_FOUND')).toBeInTheDocument();
  });
});

describe('Menu', () => {
  it('opens on press and triggers actions', async () => {
    const onAction = vi.fn();
    render(
      <Menu aria-label="Account" trigger={<Button>Alice</Button>} onAction={onAction}>
        <MenuItem id="logout">Sign out</MenuItem>
      </Menu>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Alice' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(onAction.mock.calls[0]?.[0]).toBe('logout');
  });
});

describe('Tree', () => {
  it('renders an ARIA treegrid with expandable rows', async () => {
    render(
      <Tree aria-label="Folders" defaultExpandedKeys={['root']}>
        <TreeItem id="root" title="Acme Corp">
          <TreeItem id="a" title="Finance" />
        </TreeItem>
      </Tree>,
    );
    const tree = screen.getByRole('treegrid', { name: 'Folders' });
    expect(tree).toBeInTheDocument();
    const rows = screen.getAllByRole('row');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(screen.getByRole('button', { name: /Expand or collapse Acme Corp/ }));
    expect(screen.getAllByRole('row')).toHaveLength(1);
  });
});

describe('Toast', () => {
  function Trigger() {
    const { toast } = useToast();
    return <Button onPress={() => toast({ title: 'Saved', timeout: 1000 })}>Go</Button>;
  }

  it('announces and auto-dismisses', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(
      <ToastProvider>
        <Trigger />
      </ToastProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Go' }));
    const msg = screen.getByText('Saved');
    expect(msg.closest('[aria-live="polite"]')).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1100);
    });
    expect(screen.queryByText('Saved')).toBeNull();
    vi.useRealTimers();
  });
});

describe('Progress', () => {
  it('exposes a named progressbar with its value text', () => {
    render(<Progress label="invoice-acme.pdf" value={40} />);
    const bar = screen.getByRole('progressbar', { name: 'invoice-acme.pdf' });
    expect(bar).toHaveAttribute('aria-valuenow', '40');
    expect(bar).toHaveAttribute('aria-valuetext', '40%');
  });

  it('is indeterminate without a value and shows a custom value label', () => {
    render(<Progress label="scan.png" valueLabel="Processing: scan" />);
    const bar = screen.getByRole('progressbar', { name: 'scan.png' });
    expect(bar).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByText('Processing: scan')).toBeInTheDocument();
  });
});

describe('TextAreaField', () => {
  it('is a labelled multi-line textbox', async () => {
    const onChange = vi.fn();
    render(<TextAreaField label="Comment" description="Optional" onChange={onChange} />);
    const box = screen.getByRole('textbox', { name: 'Comment' });
    expect(box.tagName).toBe('TEXTAREA');
    await userEvent.type(box, 'corrected total');
    expect(onChange).toHaveBeenLastCalledWith('corrected total');
  });
});
