import { Button, EmptyState } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { StandaloneLayout } from '../../app/StandaloneLayout';
import { usePageTitle } from '../../app/usePageTitle';
import { redirectToLogin } from './session';

/** Public page shown after logout (does not require a session). */
export function SignedOutPage() {
  const { t } = useTranslation();
  usePageTitle(t('session.signedOutTitle'));
  return (
    <StandaloneLayout>
      <EmptyState
        headingLevel={1}
        icon="logout"
        title={t('session.signedOutTitle')}
        description={t('session.signedOutBody')}
        actions={
          <Button variant="primary" onPress={() => redirectToLogin('/')}>
            {t('session.signInAgain')}
          </Button>
        }
      />
    </StandaloneLayout>
  );
}
