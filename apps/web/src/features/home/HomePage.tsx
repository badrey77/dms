import { LinkButton, Icon } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { useSession } from '../auth/session';

/** Home (S1). Phase 0: greeting + entry to Browse; recent documents arrive in Phase 1. */
export function HomePage() {
  const { t } = useTranslation();
  const { user, tenant } = useSession();
  return (
    <>
      <PageHeader title={t('home.welcome', { name: user.displayName })} documentTitle={t('home.title')} />
      <p className="mt-0 text-fg">{t('home.intro', { tenant: tenant.name })}</p>
      <LinkButton href="/browse" variant="primary">
        <Icon name="browse" />
        {t('home.browseCta')}
      </LinkButton>
    </>
  );
}
