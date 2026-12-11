import { buildDirectory, mockSignIn, resolveMockTenant } from '@dms/api-client/mocks';
import { Banner, Button, EmptyState } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router';
import { StandaloneLayout } from '../../app/StandaloneLayout';
import { usePageTitle } from '../../app/usePageTitle';

/**
 * Only registered when VITE_MOCK=1. In a real deployment nginx proxies `/auth/*` to the API, which redirects to
 * the tenant's Keycloak realm; here the SPA plays that role so the 401 → login → returnTo loop can be exercised.
 * Every demo user of the workspace is offered (Phase 2: per-user rights), the first one as the primary choice.
 */
export function MockLoginPage() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const tenant = resolveMockTenant(window.location.hostname);
  usePageTitle(t('mockLogin.title'));
  const returnTo = params.get('returnTo') ?? '/';
  const safeReturn = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
  const users = tenant ? buildDirectory(tenant.slug).users : [];

  return (
    <StandaloneLayout>
      <EmptyState
        headingLevel={1}
        icon="lock"
        title={tenant ? `${tenant.name} — ${t('mockLogin.title')}` : t('mockLogin.title')}
        description={<Banner tone="info" role="none">{t('mockLogin.body')}</Banner>}
        actions={
          tenant ? (
            <ul className="m-0 p-0 list-none flex flex-wrap justify-center gap-2" aria-label={t('mockLogin.usersLabel')}>
              {users.map((u, i) => (
                <li key={u.username}>
                  <Button
                    variant={i === 0 ? 'primary' : 'secondary'}
                    onPress={() => {
                      mockSignIn(window.location.hostname, u.username);
                      window.location.assign(safeReturn);
                    }}
                  >
                    {t('mockLogin.signInAs', { name: u.user.displayName })}
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="m-0 text-muted">{t('mockLogin.unknownWorkspace')}</p>
          )
        }
      />
    </StandaloneLayout>
  );
}
