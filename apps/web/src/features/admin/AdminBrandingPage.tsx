import {
  OCR_LANGUAGE_CHOICES,
  getGetTenantSettingsQueryKey,
  useGetTenantSettings,
  useRemoveTenantLogo,
  useUpdateTenantSettings,
  useUploadTenantLogo,
  type UploadLogoContentType,
} from '@dms/api-client';
import { Banner, Button, Option, Select, Spinner, TextField, useToast } from '@dms/ui';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { sessionQueryKey } from '../auth/session';
import { ForbiddenPage } from '../errors/ErrorPages';
import { bumpBranding, LOGO_URL } from '../tenant/branding';

const TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml'];
const MAX_BYTES = 256 * 1024;

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Admin → Branding (T7.41): workspace name and logo, shown in the app header and on the sign-in page. */
export function AdminBrandingPage() {
  const { t } = useTranslation();
  const access = useAccess();
  const allowed = access.can('admin.tenant');
  const qc = useQueryClient();
  const { toast } = useToast();
  const settings = useGetTenantSettings({ query: { enabled: allowed || access.isLoading } });
  const [name, setName] = useState<string | null>(null);
  const [logoError, setLogoError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [ocrChoice, setOcrChoice] = useState<string | null>(null);
  const saveOcr = useUpdateTenantSettings({
    mutation: {
      onSuccess: async () => {
        await qc.invalidateQueries({ queryKey: getGetTenantSettingsQueryKey() });
        setOcrChoice(null);
        toast({ tone: 'success', title: t('ocr.workspaceSaved') });
      },
    },
  });

  const refresh = async () => {
    bumpBranding();
    await Promise.all([qc.invalidateQueries({ queryKey: getGetTenantSettingsQueryKey() }), qc.invalidateQueries({ queryKey: sessionQueryKey })]);
  };
  const rename = useUpdateTenantSettings({
    mutation: {
      onSuccess: async () => {
        await refresh();
        setName(null);
        toast({ tone: 'success', title: t('branding.nameSaved') });
      },
    },
  });
  const upload = useUploadTenantLogo({
    mutation: {
      onSuccess: async () => {
        await refresh();
        toast({ tone: 'success', title: t('branding.logoSaved') });
      },
      onError: (e) => setLogoError(problemMessage(e, t)),
    },
  });
  const remove = useRemoveTenantLogo({
    mutation: {
      onSuccess: async () => {
        await refresh();
        toast({ tone: 'success', title: t('branding.logoRemoved') });
      },
      onError: (e) => setLogoError(problemMessage(e, t)),
    },
  });

  if (!access.isLoading && !allowed) return <ForbiddenPage />;

  const current = settings.data?.name ?? '';
  const value = name ?? current;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) rename.mutate({ data: { name: value.trim() } });
  };
  const pick = async (file: File | undefined) => {
    if (!file) return;
    setLogoError(null);
    if (!TYPES.includes(file.type)) return setLogoError(t('branding.logoType'));
    if (file.size > MAX_BYTES) return setLogoError(t('branding.logoSize'));
    upload.mutate({ data: { contentType: file.type as UploadLogoContentType, dataBase64: await toBase64(file) } });
  };
  const hasLogo = settings.data?.branding.hasLogo ?? false;

  return (
    <div className="flex flex-col gap-3">
      <PageHeader title={t('branding.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('branding.intro')}</p>
      {settings.isPending || access.isLoading ? (
        <Spinner label={t('app.loading')} />
      ) : settings.error ? (
        <Banner tone="danger">{problemMessage(settings.error, t)}</Banner>
      ) : (
        <div className="grid gap-4 max-w-3xl">
          <form onSubmit={submit} className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3" noValidate>
            <h2 className="m-0 text-base font-semibold text-ink">{t('branding.nameHeading')}</h2>
            <TextField label={t('branding.name')} description={t('branding.nameHint')} value={value} onChange={setName} isRequired />
            {rename.error && (
              <Banner tone="danger" role="alert">
                {problemMessage(rename.error, t)}
              </Banner>
            )}
            <div>
              <Button type="submit" variant="primary" isPending={rename.isPending} isDisabled={!value.trim() || value.trim() === current}>
                {t('branding.save')}
              </Button>
            </div>
          </form>
          <section aria-labelledby="branding-ocr" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
            <h2 id="branding-ocr" className="m-0 text-base font-semibold text-ink">
              {t('ocr.workspaceHeading')}
            </h2>
            <p className="m-0 text-sm text-muted">{t('ocr.workspaceHelp')}</p>
            <Select
              label={t('ocr.language')}
              selectedKey={ocrChoice ?? settings.data?.ocrLanguage ?? 'inherit'}
              onSelectionChange={(k) => setOcrChoice(String(k))}
              items={[{ id: 'inherit', label: t('ocr.languages.default') }, ...OCR_LANGUAGE_CHOICES.map((id) => ({ id: id as string, label: t(`ocr.languages.${id}`) }))]}
            >
              {(o) => <Option id={o.id}>{o.label}</Option>}
            </Select>
            {saveOcr.error && (
              <Banner tone="danger" role="alert">
                {problemMessage(saveOcr.error, t)}
              </Banner>
            )}
            <div>
              <Button
                variant="primary"
                isPending={saveOcr.isPending}
                isDisabled={ocrChoice === null || ocrChoice === (settings.data?.ocrLanguage ?? 'inherit')}
                onPress={() => saveOcr.mutate({ data: { ocrLanguage: ocrChoice === 'inherit' ? null : ocrChoice } })}
              >
                {t('ocr.save')}
              </Button>
            </div>
          </section>
          <section aria-labelledby="branding-logo" className="bg-surface border border-subtle rounded-card p-4 flex flex-col gap-3">
            <h2 id="branding-logo" className="m-0 text-base font-semibold text-ink">
              {t('branding.logoHeading')}
            </h2>
            <div className="flex items-center gap-4">
              {hasLogo ? (
                <img src={`${LOGO_URL}?t=${settings.dataUpdatedAt}`} alt={t('branding.logoAlt', { name: current })} className="h-16 max-w-48 object-contain border border-subtle rounded-control p-1" />
              ) : (
                <p className="m-0 text-sm text-muted">{t('branding.noLogo')}</p>
              )}
            </div>
            <p className="m-0 text-xs text-muted">{t('branding.logoHint')}</p>
            <input ref={fileInput} type="file" accept={TYPES.join(',')} className="sr-only" tabIndex={-1} aria-label={t('branding.logoFile')} data-testid="logo-file" onChange={(e) => void pick(e.target.files?.[0])} />
            {logoError && (
              <Banner tone="danger" role="alert">
                {logoError}
              </Banner>
            )}
            <div className="flex gap-2">
              <Button onPress={() => fileInput.current?.click()} isPending={upload.isPending}>
                {hasLogo ? t('branding.replaceLogo') : t('branding.uploadLogo')}
              </Button>
              {hasLogo && (
                <Button onPress={() => remove.mutate()} isPending={remove.isPending}>
                  {t('branding.removeLogo')}
                </Button>
              )}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
