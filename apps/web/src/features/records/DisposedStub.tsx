import { getDocumentDisposition } from '@dms/api-client';
import { Banner, Button, Icon, KeyValueList, Spinner } from '@dms/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';
import { problemMessage } from '../../lib/problems';

/** Saves a blob under a filename (the real PDF is `inline`: fetched, then saved, so the same code works on the mock build). */
function saveBlob(blob: Blob, name: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/** The metadata stub that replaces the content viewer of a disposed document, with the certificate of destruction (Phase 15). */
export function DisposedStub({ documentId }: { documentId: string }) {
  const { t, i18n } = useTranslation();
  const q = useQuery({ queryKey: ['/api/v1/documents', documentId, 'disposition'], queryFn: ({ signal }) => getDispositionTo(documentId, signal) });
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'long' }), [i18n.language]);
  const certificate = useMutation({
    mutationFn: async () => {
      // `apiFetch` reads text, which would corrupt a PDF: fetch the bytes with the session cookie, then save them.
      const res = await fetch(q.data?.certificateUrl ?? `/api/v1/documents/${documentId}/disposition-certificate`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(t('records.stub.certificateFailed'));
      saveBlob(await res.blob(), `${q.data?.certificateNo ?? 'certificate'}.pdf`);
    },
  });
  if (q.isPending) return <Spinner label={t('app.loading')} />;
  if (q.error) return <Banner tone="danger">{problemMessage(q.error, t)}</Banner>;
  const d = q.data;
  return (
    <section aria-label={t('records.stub.title')} data-testid="disposed-stub" className="flex flex-col gap-4 p-6">
      <div className="flex items-center gap-2 text-ink">
        <Icon name="trash" />
        <h2 className="m-0 text-lg font-semibold">{t('records.stub.title')}</h2>
      </div>
      <p className="m-0 text-sm text-fg max-w-xl">{t('records.stub.body')}</p>
      <KeyValueList
        items={[
          { key: 'name', label: t('records.stub.name'), value: <bdi>{d.name}</bdi> },
          { key: 'folder', label: t('records.impact.folder'), value: d.folderPath ? <bdi dir="ltr">{d.folderPath}</bdi> : '—' },
          { key: 'schedule', label: t('records.stub.schedule'), value: <bdi>{d.scheduleCode}{d.scheduleName ? ` (${d.scheduleName})` : ''}</bdi> },
          { key: 'date', label: t('records.stub.disposedAt'), value: <span data-testid="stub-date">{date.format(new Date(d.disposedAt))}</span> },
          { key: 'batch', label: t('records.stub.batch'), value: <bdi data-testid="stub-batch">{d.batch.code}</bdi> },
          { key: 'approver', label: t('records.stub.approvedBy'), value: <bdi>{d.approvedBy?.displayName ?? '—'}</bdi> },
          { key: 'versions', label: t('records.stub.destroyed'), value: t('records.stub.destroyedValue', { versions: d.versionCount, pages: d.pageCount }) },
          { key: 'cert', label: t('records.stub.certificateNo'), value: <bdi>{d.certificateNo}</bdi> },
        ]}
      />
      {certificate.error && (
        <Banner tone="danger" role="alert">
          {problemMessage(certificate.error, t)}
        </Banner>
      )}
      <div>
        <Button variant="primary" onPress={() => certificate.mutate()} isPending={certificate.isPending}>
          <Icon name="download" />
          {t('records.stub.certificate')}
        </Button>
      </div>
    </section>
  );
}

const getDispositionTo = (id: string, signal?: AbortSignal) => getDocumentDisposition(id, undefined, signal);
