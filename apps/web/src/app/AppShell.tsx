import { Avatar, Banner, Button, Icon, type IconName, Menu, MenuItem, cx } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, useNavigate } from 'react-router';
import { useAccess } from '../features/auth/access';
import { useSession } from '../features/auth/session';
import { SessionExpiryWarning } from '../features/auth/SessionExpiryWarning';
import { useSignOut } from '../features/auth/useSignOut';
import { TenantLogo } from '../features/tenant/branding';
import { GlobalSearch } from '../features/search/GlobalSearch';
import { useReviewCount } from '../features/review/queries';
import { NotificationBell } from '../features/notifications/NotificationBell';
import { useTaskCounts } from '../features/tasks/queries';
import { startRealtime } from '../lib/realtime';
import { useOnlineStatus } from './useOnlineStatus';

/** One realtime stream per tab (T8.41): keeps lists, documents and import jobs fresh without reloading. */
function RealtimeSync() {
  const qc = useQueryClient();
  useEffect(() => (typeof EventSource === 'undefined' ? undefined : startRealtime(qc)), [qc]);
  return null;
}

/** Skip link: first focusable element, visible on focus (SC 2.4.1). */
function SkipLink() {
  const { t } = useTranslation();
  return (
    <a
      href="#main"
      className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:start-2 focus:z-50 focus:px-3 focus:py-2 focus:bg-surface focus:text-ink focus:signature"
    >
      {t('app.skipToContent')}
    </a>
  );
}

function UserMenu() {
  const { t } = useTranslation();
  const { user } = useSession();
  const { signOut, isPending } = useSignOut();
  const navigate = useNavigate();
  return (
    <Menu
      aria-label={t('user.menu')}
      onAction={(key) => {
        if (key === 'sign-out') signOut();
        if (key === 'preferences') void navigate('/settings');
        if (key === 'notification-settings') void navigate('/settings/notifications');
      }}
      header={
        <>
          <p className="m-0 font-semibold text-ink">{user.displayName}</p>
          <p className="m-0 text-muted"><bdi dir="ltr">{user.email}</bdi></p>
        </>
      }
      trigger={
        // Accessible name starts with the visible text (SC 2.5.3): "Alice Martin, account menu".
        <Button variant="ghost" className="gap-2 px-1.5" data-testid="user-menu">
          <Avatar name={user.displayName} />
          <span className="sr-only sm:not-sr-only text-ink">{user.displayName}</span>
          <span className="sr-only">{t('user.menuSuffix')}</span>
          <Icon name="chevron-down" size={14} />
        </Button>
      }
    >
      <MenuItem id="preferences" textValue={t('user.preferences')}>
        <Icon name="settings" />
        {t('user.preferences')}
      </MenuItem>
      <MenuItem id="notification-settings" textValue={t('notifications.settingsTitle')}>
        <Icon name="bell" />
        {t('notifications.settingsTitle')}
      </MenuItem>
      <MenuItem id="sign-out" isDisabled={isPending}>
        <Icon name="logout" />
        {isPending ? t('user.signingOut') : t('user.signOut')}
      </MenuItem>
    </Menu>
  );
}

function TopBar() {
  const { t } = useTranslation();
  const { tenant } = useSession();
  return (
    <header className="sticky top-0 z-30 h-14 flex items-center gap-3 px-4 bg-surface border-b border-subtle">
      <a href="/" className="flex items-center gap-2 rounded-sm no-underline">
        <span className="inline-flex items-center justify-center w-7 h-7 rounded-control bg-ink text-white">
          <Icon name="document" size={16} />
        </span>
        <span className="label-mono text-ink">{t('app.name')}</span>
      </a>
      <span className="h-6 border-s border-subtle" aria-hidden="true" />
      <p className="m-0 flex items-center gap-2 min-w-0">
        <span className="sr-only">{t('app.workspace')}: </span>
        <TenantLogo className="w-6 h-6 shrink-0" />
        <span className="font-semibold text-ink truncate" data-testid="tenant-name">
          {tenant.name}
        </span>
      </p>
      <div className="flex-1 min-w-0 flex justify-center px-2">
        <GlobalSearch />
      </div>
      <div className="flex items-center gap-2">
        <NotificationBell />
        <UserMenu />
      </div>
    </header>
  );
}

interface NavItem {
  to: string;
  label: string;
  icon: IconName;
  end?: boolean;
  /** A count shown next to the label (read as part of the name). */
  badge?: number;
  badgeLabel?: string;
}

function NavList({ items, labelledBy }: { items: NavItem[]; labelledBy?: string }) {
  return (
    <ul className="m-0 p-0 list-none flex flex-col gap-1 px-2" aria-labelledby={labelledBy}>
      {items.map((item) => (
        <li key={item.to}>
          <NavLink
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              cx(
                'flex items-center gap-3 h-control px-2 rounded-control no-underline border-s-[3px]',
                isActive ? 'bg-selected text-ink font-semibold border-ink' : 'text-fg border-transparent hover:bg-hover',
              )
            }
          >
            <Icon name={item.icon} size={18} />
            <span className="sr-only md:not-sr-only">{item.label}</span>
            {item.badge ? (
              <span data-testid="nav-badge" className="ms-auto min-w-5 h-5 px-1 rounded-full bg-ink text-white text-xs font-semibold inline-flex items-center justify-center">
                {item.badge}
                <span className="sr-only"> {item.badgeLabel}</span>
              </span>
            ) : null}
          </NavLink>
        </li>
      ))}
    </ul>
  );
}

/** Side navigation; the Admin section only shows for users holding an admin permission (UI plan 1.11). */
function SideNav() {
  const { t } = useTranslation();
  const { can } = useAccess();
  const reviewCount = useReviewCount();
  const taskCounts = useTaskCounts();
  const taskBadge = (taskCounts?.mine ?? 0) + (taskCounts?.queue ?? 0);
  const items: NavItem[] = [
    { to: '/', label: t('nav.home'), icon: 'home', end: true },
    { to: '/browse', label: t('nav.browse'), icon: 'browse' },
    { to: '/search', label: t('nav.search'), icon: 'search', end: true },
    { to: '/search/saved', label: t('nav.savedSearches'), icon: 'bookmark' },
    { to: '/tasks', label: t('nav.tasks'), icon: 'inbox' as const, badge: taskBadge, badgeLabel: t('nav.tasksBadge', { mine: taskCounts?.mine ?? 0, queue: taskCounts?.queue ?? 0 }) },
    ...(can('review.process') ? [{ to: '/review', label: t('nav.review'), icon: 'check' as const, badge: reviewCount, badgeLabel: t('nav.reviewBadge', { count: reviewCount }) }] : []),
    { to: '/uploads', label: t('nav.uploads'), icon: 'inbox' },
    { to: '/trash', label: t('nav.trash'), icon: 'trash' },
  ];
  const admin: NavItem[] = [
    ...(can('admin.users') ? [{ to: '/admin/users', label: t('nav.adminUsers'), icon: 'users' as const }] : []),
    ...(can('admin.roles') ? [{ to: '/admin/roles', label: t('nav.adminRoles'), icon: 'key' as const }] : []),
    ...(can('admin.acls') ? [{ to: '/admin/folders', label: t('nav.adminFolders'), icon: 'folder' as const }] : []),
    ...(can('admin.workflows') ? [{ to: '/admin/workflows', label: t('nav.adminWorkflows'), icon: 'activity' as const }] : []),
    ...(can('admin.pipeline') ? [{ to: '/admin/pipeline', label: t('nav.adminPipeline'), icon: 'activity' as const }] : []),
    ...(can('admin.pipeline') ? [{ to: '/admin/capture-sources', label: t('nav.adminCaptureSources'), icon: 'inbox' as const }] : []),
    ...(can('admin.templates') ? [{ to: '/admin/templates', label: t('nav.adminTemplates'), icon: 'template' as const }] : []),
    ...(can('audit.read') ? [{ to: '/admin/audit', label: t('nav.audit'), icon: 'activity' as const }] : []),
    ...(can('admin.tenant')
      ? [
          { to: '/admin/idps', label: t('nav.adminIdps'), icon: 'shield' as const },
          { to: '/admin/branding', label: t('nav.adminBranding'), icon: 'image' as const },
          { to: '/admin/support-access', label: t('nav.adminSupport'), icon: 'lock' as const },
          { to: '/admin/usage', label: t('nav.adminUsage'), icon: 'activity' as const },
        ]
      : []),
  ];
  const records: NavItem[] = [
    ...(can('records.manage') ? [{ to: '/admin/retention', label: t('nav.retention'), icon: 'shield' as const }] : []),
    ...(can('records.legal_hold') ? [{ to: '/records/legal-holds', label: t('nav.legalHolds'), icon: 'lock' as const }] : []),
    ...(can('records.manage') ? [{ to: '/records/due', label: t('nav.retentionDue'), icon: 'history' as const }] : []),
    ...(can('records.manage') || can('records.dispose_approve') ? [{ to: '/records/dispositions', label: t('nav.dispositions'), icon: 'trash' as const }] : []),
  ];
  return (
    <nav aria-label={t('nav.main')} className="w-14 md:w-56 shrink-0 border-e border-subtle bg-surface py-3 flex flex-col gap-4">
      <NavList items={items} />
      {records.length > 0 && (
        <div className="flex flex-col gap-1">
          <p id="nav-records" className="m-0 px-3 label-mono text-muted">
            <span className="sr-only md:not-sr-only">{t('nav.records')}</span>
          </p>
          <NavList items={records} labelledBy="nav-records" />
        </div>
      )}
      {admin.length > 0 && (
        <div className="flex flex-col gap-1">
          <p id="nav-admin" className="m-0 px-3 label-mono text-muted">
            <span className="sr-only md:not-sr-only">{t('nav.admin')}</span>
          </p>
          <NavList items={admin} labelledBy="nav-admin" />
        </div>
      )}
    </nav>
  );
}

function OfflineBanner() {
  const { t } = useTranslation();
  const online = useOnlineStatus();
  if (online) return null;
  return (
    <Banner tone="warning" className="rounded-none border-s-0 border-b">
      {t('errors.offlineBanner')}
    </Banner>
  );
}

/** App shell (T0.44): skip link, top bar with tenant + user menu, side nav, main landmark. */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-dvh flex flex-col bg-canvas">
      <RealtimeSync />
      <SkipLink />
      <TopBar />
      <OfflineBanner />
      <div className="flex flex-1 min-h-0">
        <SideNav />
        <main id="main" tabIndex={-1} className="flex-1 min-w-0 p-4 md:p-6 outline-none">
          {children}
        </main>
      </div>
      <SessionExpiryWarning />
    </div>
  );
}
