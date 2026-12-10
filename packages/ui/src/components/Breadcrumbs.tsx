import {
  Breadcrumb as RACBreadcrumb,
  Breadcrumbs as RACBreadcrumbs,
  Link as RACLink,
} from 'react-aria-components';
import { cx } from '../utils';
import { Icon } from './Icon';

export interface BreadcrumbItem {
  id: string;
  label: string;
  /** Omit on the current (last) item. */
  href?: string;
}

export interface BreadcrumbsProps {
  items: BreadcrumbItem[];
  /** Accessible name of the navigation landmark. */
  'aria-label'?: string;
  className?: string;
}

/**
 * Breadcrumb trail inside a `nav` landmark. The last item is the current page (`aria-current="page"`)
 * and is not a link.
 */
export function Breadcrumbs({ items, className, 'aria-label': ariaLabel = 'Breadcrumbs' }: BreadcrumbsProps) {
  return (
    <nav aria-label={ariaLabel} className={className}>
      <RACBreadcrumbs items={items} className="flex flex-wrap items-center gap-1 m-0 p-0 list-none text-sm">
        {(item) => (
          <RACBreadcrumb id={item.id} className="flex items-center gap-1 text-muted">
            {({ isCurrent }) => (
              <>
                <RACLink
                  href={isCurrent ? undefined : item.href}
                  className={cx(
                    'rounded-sm px-0.5',
                    isCurrent ? 'text-ink font-semibold' : 'text-primary underline underline-offset-2 cursor-pointer',
                  )}
                >
                  {item.label}
                </RACLink>
                {!isCurrent && <Icon name="chevron-right" size={14} className="text-muted" />}
              </>
            )}
          </RACBreadcrumb>
        )}
      </RACBreadcrumbs>
    </nav>
  );
}
