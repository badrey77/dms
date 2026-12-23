import type { ReactNode } from 'react';
import { useSession } from '../features/auth/session';
import { useFocusOnNavigate, usePageTitle } from './usePageTitle';

export interface PageHeaderProps {
  /** Visible h1 and document title. */
  title: string;
  /** Document title override (defaults to `title`). */
  documentTitle?: string;
  /** Content above the h1 (e.g. breadcrumbs). */
  before?: ReactNode;
  /** Actions aligned to the right of the h1. */
  actions?: ReactNode;
}

/** One h1 per route; focused after client-side navigation; sets the document title with the tenant name. */
export function PageHeader({ title, documentTitle, before, actions }: PageHeaderProps) {
  const { tenant } = useSession();
  usePageTitle(documentTitle ?? title, tenant.name);
  const ref = useFocusOnNavigate<HTMLHeadingElement>();
  return (
    <div className="flex flex-col gap-2 mb-4">
      {before}
      <div className="flex items-center gap-4">
        <h1 ref={ref} tabIndex={-1} className="m-0 text-xl font-semibold text-ink outline-none truncate">
          <bdi>{title}</bdi>
        </h1>
        {actions && <div className="ms-auto flex gap-2">{actions}</div>}
      </div>
    </div>
  );
}
