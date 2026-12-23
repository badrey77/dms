import { usePlatformMe } from '@dms/api-client';
import { Avatar, Button, Icon, Menu, MenuItem, ZonePill, cx } from '@dms/ui';
import { NavLink, Outlet } from 'react-router';
import { useAuth } from './auth/AuthProvider';

function SkipLink() {
  return (
    <a
      href="#main"
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:start-2 focus:z-50 focus:px-3 focus:py-2 focus:bg-surface focus:text-ink focus:signature"
    >
      Skip to main content
    </a>
  );
}

function OperatorMenu() {
  const auth = useAuth();
  const me = usePlatformMe();
  const name = me.data?.name ?? 'Operator';
  return (
    <Menu
      aria-label="Account"
      onAction={(key) => key === 'sign-out' && auth.signOut()}
      header={
        <>
          <p className="m-0 font-semibold text-ink">{name}</p>
          <p className="m-0 text-muted">{me.data?.email ?? ''}</p>
        </>
      }
      trigger={
        <Button variant="ghost" className="gap-2 px-1.5" data-testid="operator-menu">
          <Avatar name={name} />
          <span className="sr-only sm:not-sr-only text-ink">{name}</span>
          <span className="sr-only">, account menu</span>
          <Icon name="chevron-down" size={14} />
        </Button>
      }
    >
      <MenuItem id="sign-out">
        <Icon name="logout" />
        Sign out
      </MenuItem>
    </Menu>
  );
}

const NAV = [
  { to: '/tenants', label: 'Tenants', icon: 'building' as const },
  { to: '/volumes', label: 'Volumes', icon: 'folder' as const },
  { to: '/audit', label: 'Audit', icon: 'history' as const },
];

/** Signed-in frame: header, main navigation and the routed page. */
export function Shell() {
  return (
    <div className="min-h-dvh flex flex-col bg-canvas">
      <SkipLink />
      <header className="h-14 flex items-center gap-3 px-4 bg-surface border-b border-subtle">
        <span className="inline-flex items-center justify-center w-7 h-7 rounded-control bg-ink text-white">
          <Icon name="document" size={16} />
        </span>
        <span className="label-mono text-ink">DMS</span>
        <ZonePill zone="admin">Platform</ZonePill>
        <div className="ms-auto">
          <OperatorMenu />
        </div>
      </header>
      <div className="flex flex-1">
        <nav aria-label="Main" className="w-14 md:w-56 border-e border-subtle bg-surface py-3 shrink-0">
          <ul className="m-0 p-0 list-none flex flex-col gap-1 px-2">
            {NAV.map((item) => (
              <li key={item.to}>
                <NavLink
                  to={item.to}
                  className={({ isActive }) =>
                    cx(
                      'flex items-center gap-3 h-control px-2 rounded-control no-underline border-s-[3px]',
                      isActive ? 'bg-selected text-ink font-semibold border-ink' : 'text-fg border-transparent hover:bg-hover',
                    )
                  }
                >
                  <Icon name={item.icon} size={18} />
                  <span className="sr-only md:not-sr-only">{item.label}</span>
                </NavLink>
              </li>
            ))}
          </ul>
        </nav>
        <main id="main" tabIndex={-1} className="flex-1 min-w-0 p-6 outline-none">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
