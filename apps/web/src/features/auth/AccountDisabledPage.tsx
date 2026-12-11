import { Button, ErrorState } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { StandaloneLayout } from '../../app/StandaloneLayout';
import { usePageTitle } from '../../app/usePageTitle';
import { markAccountDisabled } from './accountState';
import { useSignOut } from './useSignOut';

/** Full-page state for a deactivated account (403 USER_DEACTIVATED on any call). */
export function AccountDisabledPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { signOut, isPending } = useSignOut();
  usePageTitle(t('account.disabledTitle'));
  return (
    <StandaloneLayout>
      <ErrorState
        headingLevel={1}
        icon="user-off"
        title={t('account.disabledTitle')}
        description={t('account.disabledBody')}
        code="USER_DEACTIVATED"
        actions={
          <>
            <Button
              variant="primary"
              onPress={() => {
                // Reactivated meanwhile? Retry everything.
                markAccountDisabled(false);
                void qc.invalidateQueries();
              }}
            >
              {t('app.retry')}
            </Button>
            <Button
              onPress={() => {
                markAccountDisabled(false);
                signOut();
              }}
              isPending={isPending}
            >
              {t('user.signOut')}
            </Button>
          </>
        }
      />
    </StandaloneLayout>
  );
}
