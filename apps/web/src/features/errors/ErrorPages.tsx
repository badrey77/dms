import { Button, ErrorState, LinkButton } from '@dms/ui';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { StandaloneLayout } from '../../app/StandaloneLayout';
import { usePageTitle } from '../../app/usePageTitle';
import { markWorkspaceSuspended } from '../tenant/suspended';

/**
 * Error and workspace states (T0.44). `standalone` pages render their own landmarks (no session / no shell);
 * the others render inside the AppShell's <main>.
 */
function Frame({ standalone, children }: { standalone?: boolean; children: ReactNode }) {
  return standalone ? <StandaloneLayout>{children}</StandaloneLayout> : <div className="bg-surface border border-subtle rounded-card">{children}</div>;
}

export function WorkspaceNotFoundPage() {
  const { t } = useTranslation();
  usePageTitle(t('errors.workspaceNotFoundTitle'));
  return (
    <Frame standalone>
      <ErrorState
        headingLevel={1}
        icon="building"
        title={t('errors.workspaceNotFoundTitle')}
        description={t('errors.workspaceNotFoundBody', { host: window.location.host })}
        code="TENANT_NOT_FOUND"
      />
    </Frame>
  );
}

export function WorkspaceSuspendedPage() {
  const { t } = useTranslation();
  usePageTitle(t('errors.workspaceSuspendedTitle'));
  return (
    <Frame standalone>
      <ErrorState
        headingLevel={1}
        icon="lock"
        title={t('errors.workspaceSuspendedTitle')}
        description={t('errors.workspaceSuspendedBody')}
        code="TENANT_SUSPENDED"
        actions={
          <Button
            variant="primary"
            onPress={() => {
              markWorkspaceSuspended(false);
              window.location.reload();
            }}
          >
            {t('app.retry')}
          </Button>
        }
      />
    </Frame>
  );
}

export function OfflinePage({ onRetry, standalone }: { onRetry?: () => void; standalone?: boolean }) {
  const { t } = useTranslation();
  usePageTitle(t('errors.offlineTitle'));
  return (
    <Frame standalone={standalone}>
      <ErrorState
        headingLevel={1}
        icon="offline"
        title={t('errors.offlineTitle')}
        description={t('errors.offlineBody')}
        actions={
          <Button variant="primary" onPress={onRetry ?? (() => window.location.reload())}>
            {t('app.retry')}
          </Button>
        }
      />
    </Frame>
  );
}

export function ServerErrorPage({ onRetry, standalone, code }: { onRetry?: () => void; standalone?: boolean; code?: string }) {
  const { t } = useTranslation();
  usePageTitle(t('errors.serverTitle'));
  return (
    <Frame standalone={standalone}>
      <ErrorState
        headingLevel={1}
        title={t('errors.serverTitle')}
        description={t('errors.serverBody')}
        code={code}
        actions={
          <>
            {onRetry && (
              <Button variant="primary" onPress={onRetry}>
                {t('app.retry')}
              </Button>
            )}
            <Button onPress={() => window.location.reload()}>{t('app.reload')}</Button>
          </>
        }
      />
    </Frame>
  );
}

export function NotFoundPage() {
  const { t } = useTranslation();
  usePageTitle(t('errors.notFoundTitle'));
  return (
    <Frame>
      <ErrorState
        headingLevel={1}
        icon="search"
        title={t('errors.notFoundTitle')}
        description={t('errors.notFoundBody')}
        code="NOT_FOUND"
        actions={<LinkButton href="/browse">{t('app.goHome')}</LinkButton>}
      />
    </Frame>
  );
}

export function ForbiddenPage() {
  const { t } = useTranslation();
  usePageTitle(t('errors.forbiddenTitle'));
  return (
    <Frame>
      <ErrorState
        headingLevel={1}
        icon="lock"
        title={t('errors.forbiddenTitle')}
        description={t('errors.forbiddenBody')}
        code="FORBIDDEN"
        actions={<LinkButton href="/browse">{t('app.goHome')}</LinkButton>}
      />
    </Frame>
  );
}
