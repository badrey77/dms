import { useEffect, useRef, type ReactNode } from 'react';
import { useLocation } from 'react-router';

/** One h1 per route: sets the document title and moves focus to the heading after a client-side navigation. */
export function PageTitle({ title, before, actions }: { title: string; before?: ReactNode; actions?: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const { key } = useLocation();
  useEffect(() => {
    document.title = `${title} · Platform console · DMS`;
  }, [title]);
  useEffect(() => {
    if (key !== 'default') ref.current?.focus();
  }, [key]);
  return (
    <div className="flex flex-col gap-2 mb-4">
      {before}
      <div className="flex items-center gap-4">
        <h1 ref={ref} tabIndex={-1} className="m-0 text-xl font-semibold text-ink outline-none truncate">
          {title}
        </h1>
        {actions && <div className="ms-auto flex gap-2">{actions}</div>}
      </div>
    </div>
  );
}
