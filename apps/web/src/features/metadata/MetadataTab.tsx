import {
  putDocumentMetadata,
  searchPrincipals,
  switchDocumentTemplate,
  type Document,
  type FormValues,
  type MetadataView,
  type WithEtag,
} from '@dms/api-client';
import {
  Banner,
  Button,
  DynamicFieldsView,
  DynamicForm,
  Icon,
  Option,
  Select,
  Spinner,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  useDynamicForm,
  useToast,
  type PrincipalOption,
} from '@dms/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isVersionConflict, problemMessage } from '../../lib/problems';
import { ConflictDialog, TemplateChangeDialog } from './MetadataDialogs';
import { HistoryView, LinksSection, TagsSection } from './MetadataSections';
import { afterMetadataWrite, serverFieldErrors, useFormMessages, useMetadata, useTemplates } from './queries';
import { intlLocale } from '../../app/i18n';
import { useGuard } from '../records/guards';

/** Users for `user` fields (`GET /principals?q=`, users only). */
async function searchUsers(q: string, signal: AbortSignal): Promise<PrincipalOption[]> {
  const page = await searchPrincipals(q, signal);
  return page.items.filter((p) => p.type === 'user' && p.id).map((p) => ({ id: String(p.id), displayName: p.displayName, secondary: p.secondary ?? null }));
}

/** Edit mode: the DynamicForm of the document's template, saved with the ETag read when editing started. */
function FieldsEditor({ documentId, meta, onDone }: { documentId: string; meta: WithEtag<MetadataView>; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { toast } = useToast();
  const messages = useFormMessages();
  const fields = meta.data.template!.fields;
  const form = useDynamicForm({ fields, initialValues: meta.data.values, messages });
  // The ETag of the values being edited: a refetch while editing must not hide someone else's save (412 instead).
  const [baseEtag, setBaseEtag] = useState(meta.etag);
  const [conflict, setConflict] = useState<FormValues | null>(null);
  const [other, setOther] = useState<string[]>([]);

  const save = useMutation({
    mutationFn: ({ values, etag }: { values: FormValues; etag: string | null }) => putDocumentMetadata(documentId, { values }, etag),
    onSuccess: async (result) => {
      setConflict(null);
      await afterMetadataWrite(qc, documentId, result);
      toast({ tone: 'success', title: t('metadata.saved') });
      onDone();
    },
    onError: (e, { values }) => {
      if (isVersionConflict(e)) return setConflict(values);
      const { byField, other: rest } = serverFieldErrors(
        e,
        fields.map((f) => f.key),
      );
      if (Object.keys(byField).length) form.setServerErrors(byField);
      setOther(Object.keys(byField).length || rest.length ? rest : [problemMessage(e, t)]);
    },
  });

  return (
    <>
      <DynamicForm
        form={form}
        aria-label={t('metadata.formLabel', { name: meta.data.template!.name })}
        searchPrincipals={searchUsers}
        onSubmit={(values) => {
          setOther([]);
          save.mutate({ values: values as FormValues, etag: baseEtag });
        }}
      >
        {other.length > 0 && (
          <Banner tone="danger" role="alert" title={t('metadata.saveFailed')}>
            {other.join(' ')}
          </Banner>
        )}
        <div className="flex gap-2 justify-end">
          <Button onPress={onDone} isDisabled={save.isPending}>
            {t('items.cancel')}
          </Button>
          <Button type="submit" variant="primary" isPending={save.isPending}>
            {t('admin.save')}
          </Button>
        </div>
      </DynamicForm>
      {conflict && (
        <ConflictDialog
          documentId={documentId}
          fields={fields}
          mine={conflict}
          onClose={() => setConflict(null)}
          onReload={(latest) => {
            setConflict(null);
            void afterMetadataWrite(qc, documentId, latest);
            toast({ tone: 'info', title: t('metadata.conflict.reloaded') });
            onDone();
          }}
          onOverwrite={(latest) => {
            setBaseEtag(latest.etag);
            save.mutate({ values: conflict, etag: latest.etag });
          }}
        />
      )}
    </>
  );
}

/** Details: template picker, fields (read or edit), tags and links. */
function Details({ doc, meta }: { doc: Document; meta: WithEtag<MetadataView> }) {
  const { t, i18n } = useTranslation();
  const guard = useGuard();
  const qc = useQueryClient();
  const { toast } = useToast();
  const messages = useFormMessages();
  const editReason = guard(doc, 'editMetadata');
  const canEdit = doc.rights.includes('editMeta') && !editReason;
  const [editing, setEditing] = useState(false);
  const [changingTo, setChangingTo] = useState<string | null>(null);
  const templates = useTemplates();
  const template = meta.data.template;
  // Where a value came from, as text (values typed in this form carry no note).
  const annotations: Record<string, string> = {};
  for (const [key, p] of Object.entries(meta.data.provenance)) {
    if (p.source === 'user') continue;
    annotations[key] =
      p.source === 'extraction' && p.confidence !== null
        ? t('metadata.source.extractionConfidence', { percent: Math.round(p.confidence * 100) })
        : t(`metadata.source.${p.source}`);
  }

  const change = useMutation({
    mutationFn: ({ templateId, mapping }: { templateId: string; mapping: Record<string, string> }) =>
      switchDocumentTemplate(doc.id, { templateId, mapping, fromKeys: template?.fields.map((f) => f.key) ?? [] }, meta.etag),
    onSuccess: async (result) => {
      setChangingTo(null);
      await afterMetadataWrite(qc, doc.id, result);
      toast({ tone: 'success', title: t('metadata.templateChanged', { name: result.data.template?.name ?? '' }) });
    },
    onError: (e) => {
      if (isVersionConflict(e)) {
        setChangingTo(null);
        void afterMetadataWrite(qc, doc.id);
        toast({ tone: 'warning', title: t('metadata.conflict.reloaded') });
      } else if (!changingTo) toast({ tone: 'danger', title: t('metadata.changeFailed'), description: problemMessage(e, t) });
    },
  });

  const pick = useCallback(
    (id: string) => {
      if (id === template?.id) return;
      // No template yet: nothing to map, apply at once. Otherwise confirm the field mapping first.
      if (!template) change.mutate({ templateId: id, mapping: {} });
      else setChangingTo(id);
    },
    [template, change],
  );

  const options = [...(templates.data?.items ?? []).map((x) => ({ id: x.id, name: x.name }))];
  if (template && !options.some((o) => o.id === template.id)) options.unshift({ id: template.id, name: template.name });

  return (
    <div className="flex flex-col gap-5">
      <section aria-labelledby="meta-fields" className="flex flex-col gap-3">
        <h2 id="meta-fields" className="m-0 label-mono text-muted flex items-center gap-1.5">
          <Icon name="template" size={14} />
          {t('metadata.fields')}
        </h2>
        {canEdit && !editing ? (
          <Select
            label={t('metadata.template')}
            placeholder={t('metadata.chooseTemplate')}
            selectedKey={template?.id ?? null}
            onSelectionChange={(k) => k && pick(String(k))}
            isDisabled={change.isPending || templates.isPending}
            items={options}
          >
            {(o) => (
              <Option id={o.id} textValue={o.name}>
                {o.name}
              </Option>
            )}
          </Select>
        ) : (
          <p className="m-0 text-sm">
            <span className="label-mono text-muted me-2">{t('metadata.template')}</span>
            <span className="text-ink" data-testid="metadata-template">
              {template?.name ?? t('metadata.noTemplate')}
            </span>
          </p>
        )}
        {change.isPending && <Spinner label={t('metadata.applyingTemplate')} />}
        {!template ? (
          <p className="m-0 text-sm text-muted">{canEdit ? t('metadata.noTemplateHelp') : t('metadata.noTemplate')}</p>
        ) : editing ? (
          <FieldsEditor key={`${template.id}:${meta.data.metadataVersion}`} documentId={doc.id} meta={meta} onDone={() => setEditing(false)} />
        ) : (
          <>
            <DynamicFieldsView fields={template.fields} values={meta.data.values} locale={intlLocale(i18n.language)} messages={messages} annotations={annotations} />
            {(canEdit || editReason) && (
              <>
                <Button className="self-start" onPress={() => setEditing(true)} isDisabled={!!editReason} aria-describedby={editReason ? 'metadata-edit-reason' : undefined}>
                  <Icon name="pencil" />
                  {t('metadata.edit')}
                </Button>
                {editReason && (
                  <p id="metadata-edit-reason" className="m-0 text-sm text-fg" data-testid="metadata-edit-reason">
                    {editReason}
                  </p>
                )}
              </>
            )}
          </>
        )}
      </section>
      <TagsSection documentId={doc.id} meta={meta} canEdit={canEdit} />
      <LinksSection documentId={doc.id} canEdit={canEdit} />
      {changingTo && (
        <TemplateChangeDialog
          current={meta.data}
          targetId={changingTo}
          isPending={change.isPending}
          error={change.error}
          onConfirm={(mapping) => change.mutate({ templateId: changingTo, mapping })}
          onClose={() => {
            setChangingTo(null);
            change.reset();
          }}
        />
      )}
    </div>
  );
}

/**
 * Viewer tab "Metadata" (S7, T4.41): template and typed fields (read view, Edit with Save / Cancel, template change
 * with field mapping, 412 reload / compare), tags, links, and the History sub-view. Edit controls need `editMeta`.
 */
export function MetadataTab({ doc }: { doc: Document }) {
  const { t } = useTranslation();
  const meta = useMetadata(doc.id);
  const [section, setSection] = useState<'details' | 'history'>('details');
  if (meta.isPending) return <Spinner label={t('metadata.loading')} />;
  if (meta.error) return <Banner tone="danger">{problemMessage(meta.error, t)}</Banner>;
  return (
    <Tabs selectedKey={section} onSelectionChange={(k) => setSection(k as 'details' | 'history')}>
      <TabList aria-label={t('metadata.sections')}>
        <Tab id="details">{t('metadata.details')}</Tab>
        <Tab id="history">{t('metadata.history.title')}</Tab>
      </TabList>
      <TabPanel id="details">
        <Details doc={doc} meta={meta.data} />
      </TabPanel>
      <TabPanel id="history">
        <HistoryView documentId={doc.id} />
      </TabPanel>
    </Tabs>
  );
}
