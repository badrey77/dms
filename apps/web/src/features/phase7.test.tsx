import { setMockUser } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderApp } from '../test/renderApp';
import { markWorkspaceSuspended } from './tenant/suspended';

/** Phase 7 tenant administration screens (T7.41, T7.42) on the acme mock tenant, as ada (admin). */
beforeEach(() => {
  setMockUser('acme', 'admin');
});

describe('Admin → Usage (T7.42)', () => {
  it('shows each figure against the quota and warns at 80%', async () => {
    localStorage.setItem('dms.mock.quotaBytes', String(Math.round(1.2 * 1024 ** 3 / 0.85)));
    renderApp('/admin/usage');
    expect(await screen.findByRole('heading', { level: 1, name: 'Usage' })).toBeInTheDocument();
    const bar = await screen.findByRole('progressbar', { name: 'Storage' });
    expect(bar).toBeInTheDocument();
    expect(await screen.findByText(/Storage is at 85%/)).toBeInTheDocument();
    expect(screen.getByTestId('usage-plan')).toHaveTextContent('Standard');
  });

  it('says so when the quota is reached', async () => {
    localStorage.setItem('dms.mock.quotaBytes', String(20 * 1024 ** 2));
    renderApp('/admin/usage');
    expect(await screen.findByText(/Storage quota reached/)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Storage' })).toHaveTextContent('20 MB');
  });
});

describe('Admin → Identity providers (T7.41)', () => {
  it('tests an unreachable issuer (IDP_UNREACHABLE), then adds a working one and deletes it', async () => {
    const user = userEvent.setup();
    renderApp('/admin/idps');
    expect(await screen.findByText('No identity provider yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add identity provider' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add an identity provider' });
    await user.type(within(dialog).getByRole('textbox', { name: /^Display name/ }), 'Initech SSO');
    expect(within(dialog).getByRole('textbox', { name: /^Alias/ })).toHaveValue('initech-sso');
    await user.type(within(dialog).getByRole('textbox', { name: /^Issuer URL/ }), 'http://unreachable.test/realms/x');
    await user.type(within(dialog).getByRole('textbox', { name: /^Client ID/ }), 'dms');
    await user.type(within(dialog).getByLabelText(/^Client secret/), 's3cret');
    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Identity provider unreachable');

    const issuer = within(dialog).getByRole('textbox', { name: /^Issuer URL/ });
    await user.clear(issuer);
    await user.type(issuer, 'http://auth.test/realms/ext-initech');
    await user.click(within(dialog).getByRole('button', { name: 'Test connection' }));
    expect(await within(dialog).findByText('Connection works')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const table = await screen.findByRole('grid', { name: 'Identity providers' });
    expect(within(table).getByText('Initech SSO')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete Initech SSO' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('No identity provider yet')).toBeInTheDocument();
  }, 30_000);
});

describe('Admin → Support access (T7.41)', () => {
  it('approves a pending request for 1 hour', async () => {
    const user = userEvent.setup();
    renderApp('/admin/support-access');
    expect(await screen.findByText('1 request is waiting for your decision.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Approve access for Olga Operator' }));
    const dialog = await screen.findByRole('dialog', { name: /Approve support access/ });
    await user.click(within(dialog).getByRole('button', { name: 'Approve' }));
    const row = await screen.findByRole('row', { name: /Olga Operator/ });
    await waitFor(() => expect(row).toHaveTextContent('Approved'));
    expect(screen.getByRole('button', { name: 'Revoke access of Olga Operator' })).toBeInTheDocument();
  }, 20_000);
});

describe('Admin → Branding (T7.41)', () => {
  it('renames the workspace', async () => {
    const user = userEvent.setup();
    renderApp('/admin/branding');
    const name = await screen.findByRole('textbox', { name: /^Name/ });
    await waitFor(() => expect(name).toHaveValue('Acme Corp'));
    await user.clear(name);
    await user.type(name, 'Acme Group');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(screen.getByTestId('tenant-name')).toHaveTextContent('Acme Group'));
  }, 20_000);
});

describe('workspace suspended (T7.42)', () => {
  it('replaces the app by the full-page message once a call answers TENANT_SUSPENDED', async () => {
    renderApp('/browse');
    await screen.findByTestId('tenant-name');
    markWorkspaceSuspended();
    expect(await screen.findByRole('heading', { level: 1, name: 'Workspace suspended' })).toBeInTheDocument();
    expect(screen.queryByTestId('tenant-name')).not.toBeInTheDocument();
  });
});
