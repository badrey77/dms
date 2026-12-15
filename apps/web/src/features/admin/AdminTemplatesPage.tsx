import type { TemplateSummary } from '@dms/api-client';
import { Banner, DataTable, EmptyState, Icon, Link, LinkButton, Spinner, StatusPill, type DataTableColumn } from '@dms/ui';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { useTemplates } from '../metadata/queries';

export const templateHref = (id: string) => `/admin/templates/${encodeURIComponent(id)}`;

/** Admin → Templates (A3, T4.42): the document types of the workspace; needs `admin.templates`. */
export function AdminTemplatesPage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const navigate = useNavigate();
  const allowed = access.can('admin.templates');
  const templates = useTemplates(true);
  const date = useMemo(() => new Intl.DateTimeFormat(i18n.language, { dateStyle: 'medium' }), [i18n.language]);
  const columns = useMemo<DataTableColumn<TemplateSummary>[]>(
    () => [
      {
        id: 'name',
        header: t('templates.columnName'),
        isRowHeader: true,
        sortValue: (r) => r.name,
        cell: (r) => (
          <span className="flex flex-col items-start">
            <Link href={templateHref(r.id)} className="font-medium">
              {r.name}
            </Link>
            {r.description && <span className="text-xs text-muted">{r.description}</span>}
          </span>
        ),
      },
      { id: 'key', header: t('templates.key'), sortValue: (r) => r.key, cell: (r) => <span className="font-mono text-xs">{r.key}</span> },
      { id: 'fields', header: t('templates.columnFields'), align: 'end', sortValue: (r) => r.fieldCount, cell: (r) => r.fieldCount },
      { id: 'documents', header: t('templates.columnDocuments'), align: 'end', sortValue: (r) => r.documentCount, cell: (r) => r.documentCount },
      {
        id: 'status',
        header: t('templates.columnStatus'),
        sortValue: (r) => r.status,
        cell: (r) => <StatusPill tone={r.status === 'active' ? 'success' : 'neutral'}>{t(`templates.status.${r.status}`)}</StatusPill>,
      },
      { id: 'updated', header: t('templates.columnUpdated'), sortValue: (r) => r.updatedAt, cell: (r) => date.format(new Date(r.updatedAt)) },
    ],
    [t, date],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;
  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title={t('templates.title')}
        actions={
          allowed && (
            <LinkButton href="/admin/templates/new" variant="primary">
              <Icon name="plus" />
              {t('templates.new')}
            </LinkButton>
          )
        }
      />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('templates.intro')}</p>
      {templates.isPending || access.isLoading ? (
        <Spinner label={t('templates.loading')} />
      ) : templates.error ? (
        <Banner tone="danger">{problemMessage(templates.error, t)}</Banner>
      ) : templates.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="template" title={t('templates.empty')} description={t('templates.emptyBody')} />
        </div>
      ) : (
        <DataTable
          aria-label={t('templates.title')}
          columns={columns}
          rows={templates.data.items}
          getRowId={(r) => r.id}
          getRowText={(r) => r.name}
          onRowAction={(id) => void navigate(templateHref(id))}
          defaultSortDescriptor={{ column: 'name', direction: 'ascending' }}
        />
      )}
    </div>
  );
}
