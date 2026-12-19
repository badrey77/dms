import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';

const signedIn = () => sessionStorage.setItem('dms.console.tokens', JSON.stringify({ accessToken: 'operator-token', expiresAt: Date.now() + 3_600_000 }));

describe('platform console', () => {
  beforeEach(() => signedIn());

  it('asks an unauthenticated visitor to sign in', async () => {
    sessionStorage.clear();
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Platform console' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('lists the tenants with status, plan and storage used, inside the landmarks', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Tenants' })).toBeInTheDocument();
    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Tenants' });
    const acme = within(grid).getByRole('row', { name: /Acme Corp/ });
    expect(acme).toHaveTextContent('Active');
    expect(acme).toHaveTextContent(/standard/i);
    expect(acme).toHaveTextContent('1.2 GB');
    expect(within(grid).getByRole('row', { name: /Globex Inc/ })).toHaveTextContent(/trial/i);
  });

  it('creates a tenant and follows Provisioning to Active', async () => {
    localStorage.setItem('dms.mock.provisionMs', '1200');
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'New tenant' }));
    const dialog = await screen.findByRole('dialog', { name: 'New tenant' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Name/ }), 'Initech');
    expect(within(dialog).getByRole('textbox', { name: /^Slug/ })).toHaveValue('initech');
    await user.type(within(dialog).getByRole('textbox', { name: /^First administrator e-mail/ }), 'ian@initech.test');
    await user.click(within(dialog).getByRole('button', { name: 'Create tenant' }));
    const progress = await screen.findByRole('dialog', { name: 'Creating the workspace' });
    expect(await within(progress).findByText('Provisioning')).toBeInTheDocument();
    expect(await within(progress).findByText('Active', undefined, { timeout: 6000 })).toBeInTheDocument();
    expect(within(progress).getByText(/initech\.localhost/)).toBeInTheDocument();
  }, 20_000);

  it('opens a tenant, overrides the storage quota, suspends and reactivates it', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('link', { name: 'Globex Inc' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Globex Inc' })).toBeInTheDocument();

    const storage = await screen.findByRole('textbox', { name: /^Storage \(MB\)/ });
    await user.type(storage, '20');
    await user.click(screen.getByRole('button', { name: 'Save quota' }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: /^Storage \(MB\)/ })).toHaveDescription('Overridden'));
    expect(screen.getByRole('img', { name: /^Storage, last 30 days/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Suspend' }));
    const dialog = await screen.findByRole('dialog', { name: 'Suspend Globex Inc' });
    await user.click(within(dialog).getByRole('button', { name: 'Suspend workspace' }));
    expect(await within(dialog).findByText(/A reason is required/)).toBeInTheDocument();
    await user.type(within(dialog).getByRole('textbox', { name: /^Reason/ }), 'unpaid invoice');
    await user.click(within(dialog).getByRole('button', { name: 'Suspend workspace' }));
    expect(await screen.findByText(/unpaid invoice/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Reactivate' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Suspend' })).toBeInTheDocument());
  }, 30_000);

  it('requests support access with a reason and shows the platform audit', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('link', { name: 'Acme Corp' }));
    await user.click(await screen.findByRole('button', { name: 'Request support access' }));
    const dialog = await screen.findByRole('dialog', { name: /Request support access to Acme Corp/ });
    await user.type(within(dialog).getByRole('textbox', { name: /^Reason/ }), 'ticket 77');
    await user.click(within(dialog).getByRole('button', { name: 'Send request' }));
    const table = await screen.findByRole('grid', { name: 'Support access requests' });
    expect(await within(table).findByText('ticket 77')).toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'Audit' }));
    const audit = await screen.findByRole('grid', { name: 'Platform audit' });
    expect(within(audit).getByText('support_access.requested')).toBeInTheDocument();
  }, 30_000);

  it('shows capacity, bytes and objects per volume and tenant, edits a capacity, and lists the last GC and scrub', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('link', { name: 'Volumes' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Volumes' })).toBeInTheDocument();
    const grid = await screen.findByRole('grid', { name: 'Volumes' });
    const primary = within(grid).getByRole('row', { name: /primary/ });
    expect(primary).toHaveTextContent('100 GB');
    expect(primary).toHaveTextContent(/% full/);
    expect(within(grid).getByRole('row', { name: /renditions/ })).toHaveTextContent('No limit');
    const perTenant = await screen.findByRole('grid', { name: 'Usage per tenant' });
    expect(within(perTenant).getAllByRole('row', { name: /acme/ }).length).toBeGreaterThan(0);

    const field = screen.getByRole('textbox', { name: /^Capacity of renditions/ });
    await user.type(field, '50');
    await user.click(screen.getByRole('button', { name: 'Save capacity of renditions' }));
    await waitFor(() => expect(within(screen.getByRole('grid', { name: 'Volumes' })).getByRole('row', { name: /renditions/ })).toHaveTextContent('50 GB'));

    const maint = await screen.findByRole('grid', { name: 'Maintenance runs' });
    expect(within(maint).getByRole('row', { name: /acme/ })).toHaveTextContent(/OK .*, 12 deleted/);
    expect(within(maint).getByRole('row', { name: /globex/ })).toHaveTextContent('Never run');
  }, 30_000);
});
