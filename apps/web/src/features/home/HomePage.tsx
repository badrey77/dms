import { type HoldRefOutput, checkedOutByMeQueryKey, listCheckedOutByMe, listRecentDocuments, recentDocumentsQueryKey } from '@dms/api-client';
import { Icon, Link, LinkButton, Skeleton } from '@dms/ui';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '../../app/PageHeader';
import { problemMessage } from '../../lib/problems';
import { useSession } from '../auth/session';
import { RecordPills } from '../documents/status';
import { documentHref } from '../viewer/paths';
import { intlLocale } from '../../app/i18n';

interface Row {
  id: string;
  name: string;
  folderPath: string;
  when: string | null;
  legalHold?: boolean;
  holds?: HoldRefOutput[];
  isRecord?: boolean;
}

function DocList({
  id,
  title,
  rows,
  isPending,
  error,
  empty,
  whenLabel,
}: {
  id: string;
  title: string;
  rows: Row[];
  isPending: boolean;
  error: unknown;
  empty: string;
  whenLabel: (iso: string) => ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2 bg-surface border border-subtle rounded-card p-4 min-w-0">
      <h2 id={id} className="m-0 label-mono text-muted">
        {title}
      </h2>
      {isPending ? (
        <Skeleton lines={3} />
      ) : error ? (
        <p className="m-0 text-danger text-sm">{problemMessage(error, t)}</p>
      ) : rows.length === 0 ? (
        <p className="m-0 text-muted text-sm">{empty}</p>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-col" aria-labelledby={id}>
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-3 min-h-row py-1 border-b border-subtle last:border-b-0">
              <Icon name="document" className="text-muted shrink-0" />
              <div className="min-w-0 flex-1">
                <Link href={documentHref(r.id)} className="font-medium block truncate">
                  <bdi>{r.name}</bdi>
                </Link>
                <span className="text-xs text-muted truncate block"><bdi dir="ltr">{r.folderPath || '/'}</bdi></span>
              </div>
              <RecordPills item={r} />
              {r.when && <span className="text-xs text-fg whitespace-nowrap">{whenLabel(r.when)}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Home (S1, T3.43): greeting, "Recently viewed" (`GET /me/recent-documents`), "Checked out by me" (`?checkedOutBy=me`). */
export function HomePage() {
  const { t, i18n } = useTranslation();
  const { user, tenant } = useSession();
  const recent = useQuery({ queryKey: recentDocumentsQueryKey, queryFn: ({ signal }) => listRecentDocuments({ limit: 10 }, signal), staleTime: 0 });
  const mine = useQuery({ queryKey: checkedOutByMeQueryKey, queryFn: ({ signal }) => listCheckedOutByMe({}, signal), staleTime: 0 });
  const date = new Intl.DateTimeFormat(intlLocale(i18n.language), { dateStyle: 'medium', timeStyle: 'short' });
  const time = (iso: string) => <time dateTime={iso}>{date.format(new Date(iso))}</time>;

  return (
    <>
      <PageHeader
        title={t('home.welcome', { name: user.displayName })}
        documentTitle={t('home.title')}
        actions={
          <LinkButton href="/browse" variant="primary">
            <Icon name="browse" />
            {t('home.browseCta')}
          </LinkButton>
        }
      />
      <p className="mt-0 text-fg">{t('home.intro', { tenant: tenant.name })}</p>
      <div className="grid gap-4 lg:grid-cols-2">
        <DocList
          id="home-recent"
          title={t('home.recent')}
          rows={(recent.data?.items ?? []).map((d) => ({ id: d.id, name: d.name, folderPath: d.folderPath, when: d.lastViewedAt, legalHold: d.legalHold, holds: d.holds, isRecord: d.isRecord }))}
          isPending={recent.isPending}
          error={recent.error}
          empty={t('home.recentEmpty')}
          whenLabel={(iso) => <>{t('home.viewedAt')} {time(iso)}</>}
        />
        <DocList
          id="home-checked-out"
          title={t('home.checkedOut')}
          rows={(mine.data?.items ?? []).map((d) => ({ id: d.id, name: d.name, folderPath: d.folderPath, when: d.lock?.lockedAt ?? null, legalHold: d.legalHold, holds: d.holds, isRecord: d.isRecord }))}
          isPending={mine.isPending}
          error={mine.error}
          empty={t('home.checkedOutEmpty')}
          whenLabel={(iso) => <>{t('home.since')} {time(iso)}</>}
        />
      </div>
    </>
  );
}
