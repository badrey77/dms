import {
  declareRecord,
  getDocumentRecords,
  getGetDocumentRecordsQueryKey,
  listRetentionSchedules,
  type Document,
} from '@dms/api-client';
import { Banner, Button, Dialog, Icon, KeyValueList, Spinner, StatusPill, TextAreaField, useToast } from '@dms/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '../../app/i18n';
import { problemMessage } from '../../lib/problems';
import { invalidateDocument, invalidateFolder } from '../documents/queries';
import { AssignDialog, PeriodText, periodPartsOf } from './AdminRetentionPage';
import { reasonText, type GuardAction } from './guards';

const ACTIONS: GuardAction[] = ['delete', 'checkOut', 'checkIn', 'editContent', 'editMetadata', 'redact', 'restoreVersion'];

/** "Declare record": permanent, freezes the content. Confirmation first; an optional reason is audited. */
function DeclareDialog({ doc, onClose }: { doc: Document; onClose: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const [reason, setReason] = useState('');
  const declare = useMutation({
    mutationFn: () => declareRecord(doc.id, reason.trim() ? { reason: reason.trim() } : {}),
    onSuccess: async () => {
      await Promise.all([invalidateDocument(qc, doc.id), invalidateFolder(qc, doc.folderId), qc.invalidateQueries({ queryKey: getGetDocumentRecordsQueryKey(doc.id) })]);
      toast({ tone: 'success', title: t('records.declare.done', { name: doc.name }) });
      onClose();
    },
  });
  return (
    <Dialog title={t('records.declare.title', { name: doc.name })} isOpen onOpenChange={(o) => !o && onClose()}>
      <div className="flex flex-col gap-3">
        <Banner tone="warning" title={t('records.declare.permanentTitle')}>
          {t('records.declare.permanentBody')}
        </Banner>
        <TextAreaField label={t('records.declare.reason')} value={reason} onChange={setReason} />
        {declare.error && (
          <Banner tone="danger" role="alert">
            {problemMessage(declare.error, t)}
          </Banner>
        )}
        <div className="flex justify-end gap-2">
          <Button onPress={onClose}>{t('items.cancel')}</Button>
          <Button variant="primary" isPending={declare.isPending} onPress={() => declare.mutate()}>
            {t('records.declare.confirm')}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Viewer tab "Records" (S23): the schedule that applies, where it comes from, start and due dates, record state, holds, what is blocked. */
export function RecordsTab({ doc }: { doc: Document }) {
  const { t, i18n } = useTranslation();
  const [dialog, setDialog] = useState<null | 'declare' | 'assign'>(null);
  const records = useQuery({ queryKey: getGetDocumentRecordsQueryKey(doc.id), queryFn: ({ signal }) => getDocumentRecords(doc.id, undefined, signal) });
  const schedules = useQuery({
    queryKey: ['/api/v1/retention-schedules', 'for-document'],
    queryFn: ({ signal }) => listRetentionSchedules({ limit: 200 }, undefined, signal),
    enabled: dialog === 'assign',
  });
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'long' });
  const stamp = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });

  if (records.isPending) return <Spinner label={t('app.loading')} />;
  if (records.error) return <Banner tone="danger">{problemMessage(records.error, t)}</Banner>;
  const r = records.data;
  const ret = r.retention;
  const blocked = ACTIONS.flatMap((a) => {
    const st = r.actions[a];
    const text = st.allowed ? null : reasonText(t, i18n.language, st.reason);
    return text ? [{ action: a, text }] : [];
  });
  const sourceText = ret
    ? ret.source.type === 'document'
      ? t('records.source.document')
      : ret.source.type === 'folder'
        ? t('records.source.folder', { name: ret.source.name ?? '' })
        : t('records.source.template', { name: ret.source.name ?? '' })
    : '';

  return (
    <div className="flex flex-col gap-4 py-3" data-testid="records-tab">
      <div className="flex flex-wrap items-center gap-2">
        {r.isRecord ? (
          <StatusPill tone="records" icon="lock" className="normal-case">
            {t('records.state.record')}
          </StatusPill>
        ) : (
          <StatusPill className="normal-case">{t('records.state.notRecord')}</StatusPill>
        )}
        {r.holds.length > 0 && (
          <StatusPill tone="records" icon="shield" className="normal-case">
            {t('status.legalHold')}
          </StatusPill>
        )}
      </div>
      <KeyValueList
        items={[
          { key: 'status', label: t('records.status'), value: t(`status.lifecycle.${r.status}`, { defaultValue: r.status }) },
          ...(r.isRecord && r.declaredAt
            ? [{ key: 'declared', label: t('records.declaredLabel'), value: t('records.declaredBy', { when: stamp.format(new Date(r.declaredAt)), who: r.declaredBy?.displayName ?? '' }) }]
            : []),
          {
            key: 'schedule',
            label: t('records.schedule'),
            value: ret ? (
              <span>
                <bdi className="font-medium">{ret.schedule.code}</bdi> · <bdi>{ret.schedule.name}</bdi>
              </span>
            ) : (
              t('records.noSchedule')
            ),
          },
          ...(ret
            ? [
                { key: 'source', label: t('records.sourceLabel'), value: sourceText },
                { key: 'rule', label: t('records.rule'), value: <>{t(`records.trigger.${ret.schedule.trigger}`)}, <PeriodText parts={periodPartsOf(ret.schedule)} />, {t(`records.action.${ret.schedule.action}`)}{ret.schedule.approvalRequired ? `, ${t('records.admin.approvalRequired')}` : ''}</> },
                { key: 'start', label: t('records.start'), value: ret.startAt ? date.format(new Date(ret.startAt)) : t('records.awaitingTrigger') },
                { key: 'due', label: t('records.due'), value: <span data-testid="records-due">{ret.dueAt ? date.format(new Date(ret.dueAt)) : t('records.awaitingTrigger')}</span> },
              ]
            : []),
          {
            key: 'holds',
            label: t('records.holdsLabel'),
            value: r.holds.length > 0 ? <bdi>{r.holds.map((h) => h.name).join(', ')}</bdi> : t('records.noHolds'),
          },
        ]}
      />
      {blocked.length > 0 && (
        <section aria-label={t('records.blocked.title')} className="flex flex-col gap-1">
          <h3 className="m-0 label-mono text-muted">{t('records.blocked.title')}</h3>
          <ul className="m-0 ps-5 text-sm text-fg">
            {blocked.map((b) => (
              <li key={b.action}>
                {t(`records.blocked.${b.action}`)}: {b.text}
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="flex flex-wrap gap-2">
        {r.canDeclare && (
          <Button variant="primary" onPress={() => setDialog('declare')}>
            <Icon name="lock" />
            {t('records.declare.action')}
          </Button>
        )}
        {r.canAssign && !r.isRecord && (
          <Button onPress={() => setDialog('assign')}>{t('records.assign.documentAction')}</Button>
        )}
      </div>
      {dialog === 'declare' && <DeclareDialog doc={doc} onClose={() => setDialog(null)} />}
      {dialog === 'assign' && schedules.data && (
        <AssignDialog schedules={schedules.data.items} fixed={{ type: 'document', id: doc.id, name: doc.name }} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}
