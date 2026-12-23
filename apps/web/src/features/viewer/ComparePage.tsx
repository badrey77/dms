import {
  isApiError,
  pageImageUrl,
  useGetDocumentVersionMetadata,
  useListDocumentVersions,
  type DocumentVersion,
  type VersionMetadata,
} from '@dms/api-client';
import { ErrorState, Icon, Link, LinkButton, Skeleton, Spinner, cx } from '@dms/ui';
import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useSearchParams } from 'react-router';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useDocument } from '../documents/queries';
import { ForbiddenPage } from '../errors/ErrorPages';
import { documentHref } from './paths';
import { intlLocale } from '../../app/i18n';

const humanize = (key: string) => key.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

/** One metadata value as text (money, lists, users by name); empty values are "—". */
function formatValue(v: unknown, meta: VersionMetadata, locale: string): string {
  if (v === null || v === undefined || v === '') return '—';
  if (Array.isArray(v))
    return v.length ? v.map((x) => formatValue(x, meta, locale)).join(', ') : '—';
  if (typeof v === 'object' && 'amount' in v) {
    const m = v as { amount: number; currency?: string };
    try {
      return m.currency
        ? new Intl.NumberFormat(locale, { style: 'currency', currency: m.currency }).format(
            m.amount,
          )
        : String(m.amount);
    } catch {
      return `${m.amount} ${m.currency ?? ''}`.trim();
    }
  }
  if (typeof v === 'string') return meta.users.find((u) => u.id === v)?.displayName ?? v;
  if (typeof v === 'boolean') return v ? '✓' : '✗';
  return String(v);
}

interface Row {
  key: string;
  label: string;
  a: string;
  b: string;
}

/** Template, tags and field values of two versions side by side; rows that differ are flagged. */
function metadataRows(
  a: VersionMetadata,
  b: VersionMetadata,
  locale: string,
  t: (k: string) => string,
): Row[] {
  const rows: Row[] = [
    {
      key: '$template',
      label: t('compare.template'),
      a: a.template?.name ?? '—',
      b: b.template?.name ?? '—',
    },
    {
      key: '$tags',
      label: t('compare.tags'),
      a: a.tags.map((x) => x.name).join(', ') || '—',
      b: b.tags.map((x) => x.name).join(', ') || '—',
    },
  ];
  for (const key of [...new Set([...Object.keys(a.values), ...Object.keys(b.values)])]) {
    rows.push({
      key,
      label: b.fieldLabels[key] ?? a.fieldLabels[key] ?? humanize(key),
      a: formatValue(a.values[key], a, locale),
      b: formatValue(b.values[key], b, locale),
    });
  }
  return rows;
}

function MetadataDiff({ a, b }: { a: VersionMetadata; b: VersionMetadata }) {
  const { t, i18n } = useTranslation();
  const rows = metadataRows(a, b, intlLocale(i18n.language), t);
  const changed = rows.filter((r) => r.a !== r.b).length;
  return (
    <section
      aria-labelledby="compare-meta"
      className="bg-surface border border-subtle rounded-card p-3"
    >
      <h2 id="compare-meta" className="m-0 mb-1 text-base font-semibold text-ink">
        {t('compare.metadata')}
      </h2>
      <p className="m-0 mb-2 text-sm text-fg" role="status">
        {changed === 0
          ? t('compare.noMetadataChanges')
          : t('compare.metadataChanges', { count: changed })}
      </p>
      <table className="w-full text-sm border-collapse" data-testid="metadata-diff">
        <caption className="sr-only">{t('compare.metadata')}</caption>
        <thead>
          <tr className="text-start text-muted">
            <th scope="col" className="py-1 pe-3 font-medium">
              {t('compare.field')}
            </th>
            <th scope="col" className="py-1 pe-3 font-medium">
              v{a.versionNo}
            </th>
            <th scope="col" className="py-1 pe-3 font-medium">
              v{b.versionNo}
            </th>
            <th scope="col" className="py-1 font-medium">
              <span className="sr-only">{t('compare.change')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const differs = r.a !== r.b;
            return (
              <tr
                key={r.key}
                data-changed={differs ? 'true' : undefined}
                className={cx('border-t border-subtle', differs && 'bg-highlight/40')}
              >
                <th scope="row" className="py-1 pe-3 text-start font-medium text-ink">
                  {r.label}
                </th>
                <td className="py-1 pe-3">{r.a}</td>
                <td className="py-1 pe-3">{r.b}</td>
                <td className="py-1 text-xs font-semibold text-ink">
                  {differs ? t('compare.changed') : ''}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="m-0 mt-2 text-xs text-muted">{t('compare.reconstructed')}</p>
    </section>
  );
}

function PageColumn({
  documentId,
  documentName,
  version,
  scrollerRef,
  onScroll,
}: {
  documentId: string;
  documentName: string;
  version: DocumentVersion;
  scrollerRef: (el: HTMLDivElement | null) => void;
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void;
}) {
  const { t, i18n } = useTranslation();
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  const count = version.pageCount ?? 0;
  const heading = `compare-v${version.versionNo}`;
  return (
    <section
      aria-labelledby={heading}
      className="flex flex-col min-h-0 min-w-0 bg-surface border border-subtle rounded-card overflow-hidden"
    >
      <h2
        id={heading}
        className="m-0 px-3 py-2 text-base font-semibold text-ink border-b border-subtle"
      >
        v{version.versionNo}
        <span className="ms-2 text-sm font-normal text-fg">
          {version.createdBy.displayName} · {date.format(new Date(version.createdAt))}
        </span>
      </h2>
      <div
        ref={scrollerRef}
        role="region"
        aria-label={t('compare.pagesOf', { n: version.versionNo, name: documentName })}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        onScroll={onScroll}
        data-testid={`compare-scroller-v${version.versionNo}`}
        dir="ltr" className="flex-1 overflow-auto bg-canvas p-3 flex flex-col gap-3 outline-none focus-visible:outline-2 focus-visible:outline-ink focus-visible:outline-offset-[-2px]"
      >
        {count === 0 && <p className="m-0 text-muted text-sm">{t('viewer.noPagesBody')}</p>}
        {Array.from({ length: count }, (_, i) => i + 1).map((n) => (
          <img
            key={n}
            src={pageImageUrl(documentId, n, { size: 'view', version: version.versionNo })}
            alt={t('compare.pageAlt', { page: n, count, n: version.versionNo, name: documentName })}
            loading={n > 2 ? 'lazy' : undefined}
            className="w-full h-auto bg-surface border border-subtle shadow-sm"
          />
        ))}
      </div>
    </section>
  );
}

/**
 * Version compare (S6, T6.42): `/documents/:id/versions/compare?a=&b=`. Two columns of pages that scroll together
 * (by fraction of their height, so versions of different length stay aligned) and the metadata each version had,
 * from `GET /documents/{id}/versions/{n}/metadata` (reconstructed from the audit trail), with changed rows flagged.
 */
export function ComparePage() {
  const { t } = useTranslation();
  const { documentId = '' } = useParams();
  const [search] = useSearchParams();
  const aNo = Number(search.get('a')) || 0;
  const bNo = Number(search.get('b')) || 0;
  const doc = useDocument(documentId);
  const versions = useListDocumentVersions(documentId);
  const metaA = useGetDocumentVersionMetadata(documentId, aNo, { query: { enabled: aNo > 0 } });
  const metaB = useGetDocumentVersionMetadata(documentId, bNo, { query: { enabled: bNo > 0 } });

  const scrollers = useRef(new Map<number, HTMLDivElement>());
  const setScroller = useCallback(
    (n: number) => (el: HTMLDivElement | null) => {
      if (el) scrollers.current.set(n, el);
      else scrollers.current.delete(n);
    },
    [],
  );
  const onScroll = useCallback(
    (from: number) => (e: React.UIEvent<HTMLDivElement>) => {
      // The scroll we cause on the other column fires its own event; it finds the columns already aligned (�1 px).
      const src = e.currentTarget;
      const range = src.scrollHeight - src.clientHeight;
      const ratio = range > 0 ? src.scrollTop / range : 0;
      for (const [n, el] of scrollers.current) {
        if (n === from) continue;
        const target = Math.round(ratio * (el.scrollHeight - el.clientHeight));
        if (Math.abs(el.scrollTop - target) > 1) el.scrollTop = target;
      }
    },
    [],
  );

  if (isApiError(doc.error) && doc.error.status === 403) return <ForbiddenPage />;
  if (isApiError(doc.error) && (doc.error.status === 404 || doc.error.status === 400)) {
    return (
      <div className="bg-surface border border-subtle rounded-card">
        <ErrorState
          headingLevel={1}
          icon="document"
          title={t('viewer.notFoundTitle')}
          description={t('viewer.notFoundBody')}
          code={doc.error.code}
          actions={<LinkButton href="/browse">{t('browse.backToRoot')}</LinkButton>}
        />
      </div>
    );
  }
  if (doc.error) throw doc.error;
  const d = doc.data?.data;
  if (!d || versions.isPending) {
    return (
      <div className="flex flex-col gap-4" aria-busy="true">
        <Spinner label={t('viewer.loading')} />
        <Skeleton lines={4} className="max-w-xl" />
      </div>
    );
  }
  const list = versions.data?.items ?? [];
  const va = list.find((v) => v.versionNo === aNo);
  const vb = list.find((v) => v.versionNo === bNo);
  const back = (
    <Link
      href={documentHref(d.id, { tab: 'versions' })}
      className="inline-flex items-center gap-1 text-sm w-fit"
    >
      <Icon name="arrow-left" size={14} />
      {t('compare.back', { name: d.name })}
    </Link>
  );
  if (!va || !vb || aNo === bNo) {
    return (
      <>
        <PageHeader title={t('compare.invalidTitle')} before={back} />
        <p className="m-0 text-fg">{t('compare.invalidBody')}</p>
      </>
    );
  }
  const title = t('compare.title', { a: aNo, b: bNo });
  return (
    <div className="flex flex-col gap-3 min-h-0">
      <PageHeader title={title} documentTitle={`${title} · ${d.name}`} before={back} />
      <div className="grid grid-cols-2 gap-4 h-[calc(100vh-26rem)] min-h-[20rem]">
        <PageColumn
          documentId={d.id}
          documentName={d.name}
          version={va}
          scrollerRef={setScroller(aNo)}
          onScroll={onScroll(aNo)}
        />
        <PageColumn
          documentId={d.id}
          documentName={d.name}
          version={vb}
          scrollerRef={setScroller(bNo)}
          onScroll={onScroll(bNo)}
        />
      </div>
      {metaA.error || metaB.error ? (
        <p className="m-0 text-danger text-sm">{problemMessage(metaA.error ?? metaB.error, t)}</p>
      ) : metaA.data && metaB.data ? (
        <MetadataDiff a={metaA.data} b={metaB.data} />
      ) : (
        <Spinner label={t('compare.loadingMetadata')} />
      )}
    </div>
  );
}
