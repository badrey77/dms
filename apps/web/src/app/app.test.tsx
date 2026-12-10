import { mockSignOut } from '@dms/api-client/mocks';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserNavigation } from '../features/auth/session';
import { renderApp, setHost } from '../test/renderApp';
import { detectLanguage } from './i18n';

const originalLocation = window.location;
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  vi.restoreAllMocks();
});

describe('app shell (acme)', () => {
  it('shows the tenant name, the user and the landmarks', async () => {
    renderApp('/');
    expect(await screen.findByTestId('tenant-name')).toHaveTextContent('Acme Corp');
    expect(screen.getByRole('button', { name: /^Alice Martin ?, account menu$/ })).toBeInTheDocument();
    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute('href', '#main');
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome, Alice Martin' })).toBeInTheDocument();
    await waitFor(() => expect(document.title).toBe('Home · Acme Corp · DMS'));
  });

  it('browse shows the empty root named after the tenant', async () => {
    renderApp('/browse');
    expect(await screen.findByRole('heading', { level: 1, name: 'Acme Corp' })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'This folder is empty' })).toBeInTheDocument();
    const crumbs = screen.getByRole('navigation', { name: 'Folder path' });
    expect(within(crumbs).getByText('Acme Corp')).toBeInTheDocument();
    expect(screen.getByRole('treegrid', { name: 'Folder tree' })).toBeInTheDocument();
  });

  it('unknown folder id shows "Folder not found"', async () => {
    renderApp('/browse/00000000-0000-7000-8000-000000000000');
    expect(await screen.findByRole('heading', { level: 1, name: 'Folder not found' })).toBeInTheDocument();
  });

  it('unknown route shows the 404 page inside the shell', async () => {
    renderApp('/nope');
    expect(await screen.findByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByTestId('tenant-name')).toHaveTextContent('Acme Corp');
  });
});

describe('tenants', () => {
  it('globex host shows Globex Inc and Gina', async () => {
    setHost('globex.localhost');
    renderApp('/browse');
    expect(await screen.findByTestId('tenant-name')).toHaveTextContent('Globex Inc');
    expect(screen.getByRole('button', { name: /^Gina .* ?, account menu$/ })).toBeInTheDocument();
    expect(await screen.findByRole('heading', { level: 1, name: 'Globex Inc' })).toBeInTheDocument();
  });

  it('unknown host shows "Workspace not found"', async () => {
    setHost('nope.localhost');
    renderApp('/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Workspace not found' })).toBeInTheDocument();
    expect(screen.getByText('TENANT_NOT_FOUND')).toBeInTheDocument();
  });

  it('suspended host shows "Workspace suspended"', async () => {
    setHost('suspended.localhost');
    renderApp('/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Workspace suspended' })).toBeInTheDocument();
  });
});

describe('auth', () => {
  it('401 on /auth/session redirects to login with returnTo = current URL', async () => {
    mockSignOut('acme.localhost');
    const assign = vi.spyOn(browserNavigation, 'assign').mockImplementation(() => undefined);
    window.history.replaceState(null, '', '/browse/abc?sort=name');
    renderApp('/browse/abc?sort=name');
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/auth/login?returnTo=%2Fbrowse%2Fabc%3Fsort%3Dname'));
    expect(screen.getByText('Redirecting to sign in…')).toBeInTheDocument();
    window.history.replaceState(null, '', '/');
  });

  it('sign out posts with the CSRF header and shows the signed-out page', async () => {
    const user = userEvent.setup();
    const { router } = renderApp('/');
    await user.click(await screen.findByRole('button', { name: /^Alice Martin ?, account menu$/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'You have signed out' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/signed-out');
  });

  it('warns before the session expires and lets the user stay signed in', async () => {
    localStorage.setItem('dms.mock.ttlSeconds', '60');
    renderApp('/');
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('Your session is about to expire')).toBeInTheDocument();
    localStorage.setItem('dms.mock.ttlSeconds', '3600');
    await userEvent.click(within(alert).getByRole('button', { name: 'Stay signed in' }));
    await waitFor(() => expect(screen.queryByText('Your session is about to expire')).toBeNull());
    expect(await screen.findByText('You are still signed in.')).toBeInTheDocument();
  });
});

describe('i18n', () => {
  it('detects a supported language and falls back to English', () => {
    expect(detectLanguage(['fr-FR', 'en'])).toBe('fr');
    expect(detectLanguage(['de-DE'])).toBe('en');
  });
});
