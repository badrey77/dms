import { useGetTenantUsage, type UsageMeterOutput } from '@dms/api-client';
import { Banner, Link, Progress, Spinner } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { intlLocale } from '../../app/i18n';

export function formatSize(bytes: number, locale: string) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: i === 0 ? 0 : 1 }).format(v)} ${units[i]}`;
}

/** Admin → Usage (T7.42): each metered figure against the plan's quota, with an 80% warning and a "full" state. */
export function AdminUsagePage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.tenant');
  const usage = useGetTenantUsage({ query: { enabled: allowed || access.isLoading, refetchInterval: 60_000, staleTime: 0 } });
  const nf = new Intl.NumberFormat(intlLocale(i18n.language));
  const pf = new Intl.NumberFormat(intlLocale(i18n.language), { style: 'percent', maximumFractionDigits: 0 });

  if (!access.isLoading && !allowed) return <ForbiddenPage />;

  const figure = (m: UsageMeterOutput, value: number) => (m.metric === 'storageBytes' ? formatSize(value, intlLocale(i18n.language)) : nf.format(value));
  const row = (m: UsageMeterOutput) => {
    const label = t(`usage.metrics.${m.metric}`);
    const text =
      m.limit === null
        ? t('usage.unlimited', { used: figure(m, m.used) })
        : t('usage.of', { used: figure(m, m.used), limit: figure(m, m.limit), percent: pf.format(m.ratio ?? 0) });
    return (
      <li key={m.metric} className="flex flex-col gap-2">
        <Progress
          label={label}
          value={m.limit === null ? 0 : Math.min(100, (m.ratio ?? 0) * 100)}
          valueLabel={text}
          tone={m.exceeded || m.warning ? 'danger' : 'primary'}
        />
        {m.exceeded ? (
          <Banner tone="danger" role="alert">
            {t('usage.exceeded', { metric: label })}
          </Banner>
        ) : m.warning ? (
          <Banner tone="warning" role="status">
            {t('usage.warning', { metric: label, percent: pf.format(m.ratio ?? 0) })}
          </Banner>
        ) : null}
      </li>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <PageHeader title={t('usage.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('usage.intro')}</p>
      {usage.isPending || access.isLoading ? (
        <Spinner label={t('app.loading')} />
      ) : usage.error ? (
        <Banner tone="danger">{problemMessage(usage.error, t)}</Banner>
      ) : (
        <div className="flex flex-col gap-4 max-w-3xl">
          <p className="m-0 text-sm">
            {t('usage.plan')}: <strong data-testid="usage-plan">{usage.data.planName}</strong>
          </p>
          <section aria-label={t('usage.title')} className="bg-surface border border-subtle rounded-card p-4">
            <ul className="m-0 p-0 list-none flex flex-col gap-5">{usage.data.meters.map(row)}</ul>
          </section>
          <section aria-labelledby="usage-limits" className="bg-surface border border-subtle rounded-card p-4">
            <h2 id="usage-limits" className="m-0 mb-2 text-base font-semibold text-ink">
              {t('usage.limits')}
            </h2>
            <ul className="m-0 ps-5 text-sm flex flex-col gap-1">
              <li>{t('usage.maxFile', { size: formatSize(usage.data.quota.maxFileBytes, intlLocale(i18n.language)) })}</li>
              <li>{t('usage.filesPerBatch', { count: usage.data.quota.filesPerBatch })}</li>
              <li>{t('usage.apiRate', { count: usage.data.quota.apiRatePerMinute })}</li>
            </ul>
          </section>
          <p className="m-0 text-sm text-muted">
            {t('usage.upgradeHint')} <Link href="/admin/users">{t('nav.adminUsers')}</Link>
          </p>
        </div>
      )}
    </div>
  );
}
