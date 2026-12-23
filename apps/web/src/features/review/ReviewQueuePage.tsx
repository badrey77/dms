import {
  claimReviewItem,
  getFolder,
  releaseReviewItem,
  type ListReviewItemsParams,
  type ReviewItem,
  type ReviewReasonCode,
} from '@dms/api-client';
import { Banner, Button, DataTable, EmptyState, Icon, Link, Option, Select, Spinner, StatusPill, useToast, type DataTableColumn } from '@dms/ui';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useAccess } from '../auth/access';
import { ForbiddenPage } from '../errors/ErrorPages';
import { useTemplates } from '../metadata/queries';
import { invalidateReview, isLeaseLost, reasonText, useReviewList } from './queries';
import { intlLocale } from '../../app/i18n';

const ALL = 'all';
const REASONS: ReviewReasonCode[] = ['LOW_CLASSIFICATION', 'REQUIRED_MISSING', 'LOW_CONFIDENCE', 'INVALID_VALUE', 'POSSIBLE_DUPLICATE', 'LOOKUP_FAILED', 'MANUAL_HOLD'];
const CLAIMS = ['all', 'me', 'unclaimed', 'others'] as const;

export const reviewHref = (id: string) => `/review/${encodeURIComponent(id)}`;

/**
 * Review queue S14 (T9.40, `review.process`): the documents the pipeline could not file by itself, oldest first. Filters (template, reason,
 * folder, mine / unclaimed), claim and release with the lease shown ("Maria, until 14:32"), and the way into the workbench. Refreshed by
 * `review.updated` on the realtime stream (and every 30 s as a fallback).
 */
export function ReviewQueuePage() {
  const { t, i18n } = useTranslation();
  const access = useAccess();
  const allowed = access.can('review.process');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [template, setTemplate] = useState(ALL);
  const [reason, setReason] = useState(ALL);
  const [folder, setFolder] = useState(ALL);
  const [claim, setClaim] = useState<(typeof CLAIMS)[number]>(ALL);
  const time = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { timeStyle: 'short' }), [i18n.language]);
  const date = useMemo(() => new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' }), [i18n.language]);

  const enabled = allowed || access.isLoading;
  const params: ListReviewItemsParams = {
    ...(template !== ALL ? { templateId: template } : {}),
    ...(reason !== ALL ? { reason: reason as ReviewReasonCode } : {}),
    ...(folder !== ALL ? { folderId: folder } : {}),
    ...(claim !== ALL ? { claimed: claim } : {}),
    limit: 100,
  };
  const list = useReviewList(params, enabled);
  // Folder choices come from the unfiltered queue (the filtered list would lose the other folders).
  const everything = useReviewList({ limit: 100 }, enabled);
  const templates = useTemplates();
  const folderIds = useMemo(() => [...new Set((everything.data?.items ?? []).map((i) => i.folderId).filter((x): x is string => !!x))], [everything.data]);
  const folderNames = useQueries({
    queries: folderIds.map((id) => ({ queryKey: ['review-folder', id], queryFn: () => getFolder(id), staleTime: 5 * 60_000 })),
  });
  const folderName = (id: string | null) => {
    const i = folderIds.indexOf(id ?? '');
    return i >= 0 ? (folderNames[i]?.data?.path ?? folderNames[i]?.data?.name ?? id) : id;
  };

  const claimMut = useMutation({
    mutationFn: (item: ReviewItem) => claimReviewItem(item.id),
    onSuccess: (_d, item) => toast({ tone: 'success', title: t('review.claimed', { name: item.documentName }) }),
    onError: (e, item) =>
      toast({ tone: 'danger', title: isLeaseLost(e) ? t('review.claimTaken', { name: item.documentName }) : t('review.claimFailed', { name: item.documentName }), description: problemMessage(e, t) }),
    onSettled: () => void invalidateReview(qc),
  });
  const releaseMut = useMutation({
    mutationFn: (item: ReviewItem) => releaseReviewItem(item.id),
    onSuccess: (_d, item) => toast({ tone: 'success', title: t('review.released', { name: item.documentName }) }),
    onError: (e, item) => toast({ tone: 'danger', title: t('review.releaseFailed', { name: item.documentName }), description: problemMessage(e, t) }),
    onSettled: () => void invalidateReview(qc),
  });

  const columns = useMemo<DataTableColumn<ReviewItem>[]>(
    () => [
      {
        id: 'document',
        header: t('review.columnDocument'),
        isRowHeader: true,
        sortValue: (i) => i.documentName,
        cell: (i) => (
          <span className="inline-flex items-center gap-2">
            <Icon name="document" size={18} className="text-muted shrink-0" />
            <Link href={reviewHref(i.id)}>
              <bdi>{i.documentName}</bdi>
            </Link>
          </span>
        ),
      },
      {
        id: 'reasons',
        header: t('review.columnReasons'),
        cell: (i) => (
          <ul className="m-0 p-0 list-none flex flex-col gap-1">
            {i.reasons.map((r, n) => (
              <li key={n} className="text-sm text-fg">
                <bdi>{reasonText(r, t, (k) => k)}</bdi>
              </li>
            ))}
          </ul>
        ),
      },
      {
        id: 'template',
        header: t('review.columnTemplate'),
        sortValue: (i) => i.classification.candidates[0]?.name ?? '',
        cell: (i) => {
          const c = i.classification.candidates.find((x) => x.templateId === i.templateId) ?? i.classification.candidates[0];
          return c ? (
            <span>
              <bdi>{c.name}</bdi> <span className="text-muted">{Math.round(c.confidence * 100)}%</span>
            </span>
          ) : (
            <span className="text-muted">{t('review.noTemplate')}</span>
          );
        },
      },
      {
        id: 'folder',
        header: t('review.columnFolder'),
        sortValue: (i) => folderName(i.folderId) ?? '',
        cell: (i) => <bdi className="text-fg">{folderName(i.folderId) ?? '–'}</bdi>,
      },
      {
        id: 'claim',
        header: t('review.columnClaim'),
        cell: (i) =>
          i.status === 'claimed' && i.leaseUntil ? (
            <StatusPill tone={i.claimedByMe ? 'pipeline' : 'warning'} className="normal-case" icon="lock">
              {i.claimedByMe
                ? t('review.claimedByYou', { time: time.format(new Date(i.leaseUntil)) })
                : t('review.claimedBy', { name: i.claimedBy?.displayName ?? t('review.someone'), time: time.format(new Date(i.leaseUntil)) })}
            </StatusPill>
          ) : (
            <span className="text-muted">{t('review.unclaimed')}</span>
          ),
      },
      {
        id: 'created',
        header: t('review.columnWaiting'),
        sortValue: (i) => i.createdAt,
        cell: (i) => (
          <time dateTime={i.createdAt} className="text-fg whitespace-nowrap">
            {date.format(new Date(i.createdAt))}
          </time>
        ),
      },
      {
        id: 'actions',
        header: t('review.columnActions'),
        hideHeader: true,
        hideable: false,
        cell: (i) => (
          <span className="flex gap-2">
            <Button variant="primary" onPress={() => void navigate(reviewHref(i.id))} aria-label={t('review.openItem', { name: i.documentName })}>
              {t('review.open')}
            </Button>
            {i.status === 'open' && (
              <Button onPress={() => claimMut.mutate(i)} aria-label={t('review.claimItem', { name: i.documentName })}>
                {t('review.claim')}
              </Button>
            )}
            {i.claimedByMe && (
              <Button onPress={() => releaseMut.mutate(i)} aria-label={t('review.releaseItem', { name: i.documentName })}>
                {t('review.release')}
              </Button>
            )}
          </span>
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, time, date, claimMut, releaseMut, navigate, folderNames, folderIds],
  );

  if (!access.isLoading && !allowed) return <ForbiddenPage />;

  const templateItems = [{ id: ALL, label: t('review.allTemplates') }, ...(templates.data?.items ?? []).map((x) => ({ id: x.id, label: x.name }))];
  const reasonItems = [{ id: ALL, label: t('review.allReasons') }, ...REASONS.map((id) => ({ id: id as string, label: t(`review.reasonName.${id}`) }))];
  const folderItems = [{ id: ALL, label: t('review.allFolders') }, ...folderIds.map((id) => ({ id, label: String(folderName(id)) }))];
  const claimItems = CLAIMS.map((id) => ({ id: id as string, label: t(`review.claimFilter.${id}`) }));

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('review.title')} />
      <p className="m-0 text-sm text-fg max-w-3xl">{t('review.intro')}</p>
      <div className="flex flex-wrap items-end gap-3" role="group" aria-label={t('review.filters')}>
        <Select label={t('review.filterTemplate')} selectedKey={template} onSelectionChange={(k) => setTemplate(String(k))} items={templateItems}>
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>
        <Select label={t('review.filterReason')} selectedKey={reason} onSelectionChange={(k) => setReason(String(k))} items={reasonItems}>
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>
        <Select label={t('review.filterFolder')} selectedKey={folder} onSelectionChange={(k) => setFolder(String(k))} items={folderItems}>
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>
        <Select label={t('review.filterClaim')} selectedKey={claim} onSelectionChange={(k) => setClaim(String(k) as (typeof CLAIMS)[number])} items={claimItems}>
          {(o) => <Option id={o.id}>{o.label}</Option>}
        </Select>
      </div>
      {list.isPending ? (
        <Spinner label={t('app.loading')} />
      ) : list.error ? (
        <Banner tone="danger">{problemMessage(list.error, t)}</Banner>
      ) : list.data.items.length === 0 ? (
        <div className="bg-surface border border-subtle rounded-card">
          <EmptyState icon="check" title={t('review.emptyTitle')} description={t('review.emptyBody')} />
        </div>
      ) : (
        <DataTable
          aria-label={t('review.title')}
          columns={columns}
          rows={list.data.items}
          getRowId={(i) => i.id}
          getRowText={(i) => i.documentName}
          defaultSortDescriptor={{ column: 'created', direction: 'ascending' }}
        />
      )}
      <p className="m-0 text-xs text-muted" aria-live="polite">
        {t('review.countLine', { count: list.data?.count ?? 0 })}
      </p>
    </div>
  );
}
