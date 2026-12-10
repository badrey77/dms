import type { ReactNode } from 'react';
import { cx } from '../utils';
import { Icon, type IconName } from './Icon';

type HeadingLevel = 1 | 2 | 3;

export interface EmptyStateProps {
  title: string;
  description?: ReactNode;
  icon?: IconName;
  /** Buttons or links (shown only when the user may act). */
  actions?: ReactNode;
  /** Heading level so the state fits the page outline. Default 2. */
  headingLevel?: HeadingLevel;
  /** `zone` draws the handoff's dashed zone motif (e.g. a future drop zone). */
  appearance?: 'plain' | 'zone';
  className?: string;
}

function Heading({ level, children, id }: { level: HeadingLevel; children: ReactNode; id?: string }) {
  const Tag = `h${level}` as const;
  return (
    <Tag id={id} className="m-0 text-base font-semibold text-ink">
      {children}
    </Tag>
  );
}

/** Explains why an area has no content and what the user can do next. */
export function EmptyState({
  title,
  description,
  icon = 'folder-open',
  actions,
  headingLevel = 2,
  appearance = 'plain',
  className,
}: EmptyStateProps) {
  return (
    <section
      className={cx(
        'flex flex-col items-center text-center gap-3 px-6 py-12',
        appearance === 'zone' && 'border-2 border-dashed border-control rounded-zone bg-surface',
        className,
      )}
    >
      <span className="inline-flex items-center justify-center w-12 h-12 rounded-full bg-selected text-ink">
        <Icon name={icon} size={24} />
      </span>
      <Heading level={headingLevel}>{title}</Heading>
      {description && <p className="m-0 max-w-prose text-muted">{description}</p>}
      {actions && <div className="flex flex-wrap justify-center gap-2 mt-1">{actions}</div>}
    </section>
  );
}

export interface ErrorStateProps extends Omit<EmptyStateProps, 'icon' | 'appearance'> {
  icon?: IconName;
  /** Short machine code shown in mono for support (e.g. "TENANT_NOT_FOUND"). */
  code?: string;
}

/** Recoverable error state (403, 404, offline, server error, workspace states). */
export function ErrorState({ code, icon = 'alert', description, ...rest }: ErrorStateProps) {
  return (
    <EmptyState
      {...rest}
      icon={icon}
      description={
        <>
          {description}
          {code && (
            <span className="block mt-2 label-mono text-muted">
              <span className="sr-only">Error code: </span>
              {code}
            </span>
          )}
        </>
      }
    />
  );
}
