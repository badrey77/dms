import {
  getGetNotificationSettingsQueryKey,
  getNotificationSettings,
  updateNotificationSettings,
} from '@dms/api-client';
import { Banner, Checkbox, Spinner, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';

/** Notification settings (T13.40): per event type, email on or off. The bell always receives them; each change saves at once. */
export function NotificationSettingsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const key = getGetNotificationSettingsQueryKey();
  const q = useQuery({ queryKey: key, queryFn: ({ signal }) => getNotificationSettings(undefined, signal) });
  const save = useMutation({
    mutationFn: (v: { eventType: string; email: boolean }) =>
      updateNotificationSettings({ items: [v as { eventType: 'task.assigned'; email: boolean }] }),
    onSuccess: (d) => {
      qc.setQueryData(key, d);
      toast({ tone: 'success', title: t('notifications.saved') });
    },
    onError: (e) => {
      toast({ tone: 'danger', title: t('notifications.saveFailed'), description: problemMessage(e, t) });
      void qc.invalidateQueries({ queryKey: key });
    },
  });
  return (
    <div className="flex flex-col gap-4 max-w-2xl">
      <PageHeader title={t('notifications.settingsTitle')} />
      <p className="m-0 text-sm text-fg">{t('notifications.settingsIntro')}</p>
      {q.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : q.error ? (
        <Banner tone="danger">{problemMessage(q.error, t)}</Banner>
      ) : (
        <fieldset className="m-0 p-4 bg-surface border border-subtle rounded-card flex flex-col gap-3">
          <legend className="label-mono text-muted px-1">{t('notifications.emailLegend')}</legend>
          {q.data.items.map((s) => (
            <Checkbox
              key={s.eventType}
              isSelected={s.email}
              isDisabled={save.isPending}
              onChange={(email) => save.mutate({ eventType: s.eventType, email })}
            >
              {s.label}
            </Checkbox>
          ))}
        </fieldset>
      )}
    </div>
  );
}
