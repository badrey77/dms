import type { Density, PreferredLanguage, ViewMode } from '@dms/api-client';
import { Radio, RadioGroup, Spinner, useToast } from '@dms/ui';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { usePreferences, useUpdatePreferences } from './preferences';

const AUTO = 'auto';

/**
 * Preferences (U1, T3.43), from the avatar menu: density, language and the default document view. Each change is
 * saved at once (`PATCH /me/preferences`) and applied app-wide without a reload.
 */
export function PreferencesPage() {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { preferences, isLoading } = usePreferences();
  const update = useUpdatePreferences();

  const save = (patch: Parameters<typeof update.mutate>[0]) =>
    update.mutate(patch, {
      onSuccess: () => toast({ tone: 'success', title: t('preferences.saved') }),
      onError: (e) => toast({ tone: 'danger', title: t('preferences.saveFailed'), description: problemMessage(e, t) }),
    });

  return (
    <>
      <PageHeader title={t('preferences.title')} />
      <p className="mt-0 text-fg max-w-2xl">{t('preferences.intro')}</p>
      {isLoading ? (
        <Spinner label={t('preferences.loading')} />
      ) : (
        <div className="flex flex-col gap-8 max-w-2xl bg-surface border border-subtle rounded-card p-6">
          <RadioGroup
            label={t('preferences.density.label')}
            description={t('preferences.density.description')}
            value={preferences.density}
            onChange={(v) => save({ density: v as Density })}
          >
            <Radio value="comfortable" description={t('preferences.density.comfortableHint')}>
              {t('preferences.density.comfortable')}
            </Radio>
            <Radio value="compact" description={t('preferences.density.compactHint')}>
              {t('preferences.density.compact')}
            </Radio>
          </RadioGroup>

          <RadioGroup
            label={t('preferences.language.label')}
            description={t('preferences.language.description')}
            value={preferences.language ?? AUTO}
            onChange={(v) => save({ language: v === AUTO ? null : (v as PreferredLanguage) })}
          >
            <Radio value={AUTO}>{t('preferences.language.auto')}</Radio>
            {/* Language names are shown in their own language, so they are marked up with it (SC 3.1.2). */}
            <Radio value="en">
              <span lang="en">English</span>
            </Radio>
            <Radio value="fr">
              <span lang="fr">Français</span>
            </Radio>
            <Radio value="ar">
              <span lang="ar">العربية</span>
            </Radio>
          </RadioGroup>

          <RadioGroup
            label={t('preferences.defaultView.label')}
            description={t('preferences.defaultView.description')}
            value={preferences.viewer.defaultMode}
            onChange={(v) => save({ viewer: { defaultMode: v as ViewMode } })}
          >
            <Radio value="pages">{t('viewer.view.page')}</Radio>
            <Radio value="text">{t('viewer.view.text')}</Radio>
            <Radio value="both">{t('viewer.view.both')}</Radio>
          </RadioGroup>
        </div>
      )}
    </>
  );
}
