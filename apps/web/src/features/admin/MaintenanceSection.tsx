import { getListMaintenanceRunsQueryKey, useListMaintenanceRuns, useRunMaintenance, type MaintenanceKind, type MaintenanceRun } from '@dms/api-client';
import { Banner, Button, Icon, Spinner, StatusPill, useToast, type PillTone } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { problemMessage } from '../../lib/problems';
import { intlLocale } from '../../app/i18n';

const KINDS: MaintenanceKind[] = ['gc', 'scrub'];
const tone = (s: MaintenanceRun['status']): PillTone => (s === 'ok' ? 'success' : s === 'error' ? 'danger' : 'pipeline');

/** Admin maintenance (T10.25): the last garbage collection and scrub run, and "Run now" (queued; the nightly and weekly runs are automatic). */
export function MaintenanceSection() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const runs = useListMaintenanceRuns({ query: { refetchInterval: (q) => (q.state.data?.items.some((r) => r.status === 'running') ? 3000 : false) } });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);
  const run = useRunMaintenance({
    mutation: {
      onSuccess: async (_d, { kind }) => {
        toast({ tone: 'success', title: t('maint.queued', { kind: t(`maint.kinds.${kind}`) }) });
        await qc.invalidateQueries({ queryKey: getListMaintenanceRunsQueryKey() });
      },
      onError: (e, { kind }) => toast({ tone: 'danger', title: t('maint.runFailed', { kind: t(`maint.kinds.${kind}`) }), description: problemMessage(e, t) }),
    },
  });
  const last = (kind: MaintenanceKind) => runs.data?.items.find((r) => r.kind === kind);
  const stats = (r: MaintenanceRun) => {
    const s = r.stats as Record<string, number | undefined>;
    if (r.kind === 'gc') return t('maint.gcStats', { deleted: s.deleted ?? 0, candidates: s.candidates ?? 0 });
    return t('maint.scrubStats', { checked: s.checked ?? 0 });
  };
  return (
    <section aria-labelledby="maint-title" className="flex flex-col gap-2">
      <h2 id="maint-title" className="m-0 text-base font-semibold text-ink">
        {t('maint.title')}
      </h2>
      <p className="m-0 text-sm text-fg max-w-3xl">{t('maint.intro')}</p>
      {runs.isPending ? (
        <Spinner label={t('maint.loading')} />
      ) : runs.error ? (
        <Banner tone="danger">{problemMessage(runs.error, t)}</Banner>
      ) : (
        <ul className="m-0 p-0 list-none grid gap-3 sm:grid-cols-2" data-testid="maintenance">
          {KINDS.map((kind) => {
            const r = last(kind);
            const name = t(`maint.kinds.${kind}`);
            return (
              <li key={kind} className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-2">
                <span className="font-medium text-ink">{name}</span>
                <span className="text-sm text-fg flex flex-wrap items-center gap-2">
                  {r ? (
                    <>
                      <StatusPill tone={tone(r.status)} className="normal-case">
                        {t(`maint.status.${r.status}`)}
                      </StatusPill>
                      <span>
                        {t('maint.lastRun')}: <time dateTime={r.startedAt}>{date.format(new Date(r.startedAt))}</time>
                      </span>
                      {r.status !== 'running' && <span className="text-muted">{r.error ?? stats(r)}</span>}
                    </>
                  ) : (
                    <span className="text-muted">{t('maint.never')}</span>
                  )}
                </span>
                <div>
                  <Button onPress={() => run.mutate({ kind })} isPending={run.isPending && run.variables?.kind === kind} aria-label={t('maint.runNowItem', { kind: name })}>
                    <Icon name="restore" />
                    {t('maint.runNow')}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
