import type { ReactNode } from 'react';
import { Label, ProgressBar } from 'react-aria-components';
import { cx, initials } from '../utils';
import { Icon, type IconName } from './Icon';

export type Tone = 'info' | 'success' | 'warning' | 'danger';

const toneClass: Record<Tone, string> = {
  info: 'bg-primary-tint text-ink border-primary',
  success: 'bg-success-tint text-ink border-success-fill',
  warning: 'bg-warning-tint text-ink border-warning-fill',
  danger: 'bg-danger-tint text-ink border-danger',
};
const toneIcon: Record<Tone, IconName> = { info: 'info', success: 'check', warning: 'alert', danger: 'alert' };
const toneIconColor: Record<Tone, string> = {
  info: 'text-primary',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
};

export interface BannerProps {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  actions?: ReactNode;
  /** `alert` interrupts screen readers; use for urgent states only (e.g. session expiring). */
  role?: 'status' | 'alert' | 'none';
  className?: string;
}

/** Inline page-level message. The icon is paired with text, so meaning is never colour-only. */
export function Banner({ tone = 'info', title, children, actions, role = 'status', className }: BannerProps) {
  return (
    <div
      role={role === 'none' ? undefined : role}
      className={cx('flex items-start gap-3 border-l-4 rounded-control px-4 py-3', toneClass[tone], className)}
    >
      <Icon name={toneIcon[tone]} size={18} className={cx('mt-0.5 shrink-0', toneIconColor[tone])} />
      <div className="flex-1 min-w-0">
        {title && <p className="m-0 font-semibold text-ink">{title}</p>}
        {children && <div className="text-fg">{children}</div>}
      </div>
      {actions && <div className="flex gap-2 shrink-0">{actions}</div>}
    </div>
  );
}

export type PillTone = 'neutral' | 'primary' | 'pipeline' | 'records' | 'success' | 'warning' | 'danger';

const pillClass: Record<PillTone, string> = {
  neutral: 'bg-selected text-ink border-control',
  primary: 'bg-primary-tint text-primary border-primary',
  pipeline: 'bg-pipeline-tint text-pipeline border-pipeline',
  records: 'bg-records-tint text-records border-records',
  success: 'bg-success-tint text-success border-success-fill',
  warning: 'bg-warning-tint text-warning border-warning-fill',
  danger: 'bg-danger-tint text-danger border-danger',
};

export interface StatusPillProps {
  tone?: PillTone;
  icon?: IconName;
  children: ReactNode;
  className?: string;
}

/** Mono uppercase status pill (handoff label style). Always carries text. */
export function StatusPill({ tone = 'neutral', icon, children, className }: StatusPillProps) {
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1 px-2 py-0.5 border rounded-full label-mono whitespace-nowrap',
        pillClass[tone],
        className,
      )}
    >
      {icon && <Icon name={icon} size={12} />}
      {children}
    </span>
  );
}

export interface ZonePillProps {
  zone: 'capture' | 'review' | 'records' | 'admin';
  children: ReactNode;
}

const zoneClass = {
  capture: 'bg-primary',
  review: 'bg-pipeline',
  records: 'bg-records',
  admin: 'bg-ink',
} as const;

/** Solid zone label pill marking an area header (UI plan §4.3 signature element). */
export function ZonePill({ zone, children }: ZonePillProps) {
  return (
    <span className={cx('inline-block px-2 py-0.5 rounded-control text-white label-mono', zoneClass[zone])}>
      {children}
    </span>
  );
}

export interface AvatarProps {
  name: string;
  size?: 'sm' | 'md';
  className?: string;
}

/** Initials avatar. Decorative when the name is shown next to it. */
export function Avatar({ name, size = 'sm', className }: AvatarProps) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex items-center justify-center rounded-full bg-ink text-white font-semibold shrink-0',
        size === 'sm' ? 'w-7 h-7 text-xs' : 'w-9 h-9 text-sm',
        className,
      )}
    >
      {initials(name)}
    </span>
  );
}

export interface SpinnerProps {
  /** Accessible label, e.g. "Loading folder". */
  label: string;
  size?: number;
  className?: string;
}

/** Indeterminate progress (role=progressbar with a name). */
export function Spinner({ label, size = 20, className }: SpinnerProps) {
  return (
    <ProgressBar isIndeterminate aria-label={label} className={cx('inline-flex', className)}>
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="animate-spin text-ink">
        <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
        <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      </svg>
    </ProgressBar>
  );
}

export interface SkeletonProps {
  className?: string;
  lines?: number;
}

/** Loading placeholder; hidden from assistive tech (pair with a Spinner or live text). */
export function Skeleton({ className, lines = 1 }: SkeletonProps) {
  return (
    <div aria-hidden="true" className={cx('flex flex-col gap-2', className)}>
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className="h-4 rounded-control bg-hover animate-pulse" style={{ width: `${90 - (i % 3) * 15}%` }} />
      ))}
    </div>
  );
}

export interface KeyValueListProps {
  items: Array<{ key: string; label: string; value: ReactNode }>;
  className?: string;
}

/** Metadata key/value list (`dl`), keys in the mono label style. */
export function KeyValueList({ items, className }: KeyValueListProps) {
  return (
    <dl className={cx('grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 m-0', className)}>
      {items.map((item) => (
        <div key={item.key} className="contents">
          <dt className="label-mono text-muted pt-0.5">{item.label}</dt>
          <dd className="m-0 text-ink">{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface ProgressProps {
  /** Visible label, e.g. the file name. */
  label: string;
  /** 0–100; omit for indeterminate. */
  value?: number;
  /** Text after the label, e.g. "42%" or "Processing: scan". Defaults to the percentage. */
  valueLabel?: string;
  tone?: 'primary' | 'pipeline' | 'success' | 'danger';
  className?: string;
}

const barTone = { primary: 'bg-primary', pipeline: 'bg-pipeline', success: 'bg-success-fill', danger: 'bg-danger' } as const;

/** Labelled progress bar (role=progressbar, value announced). Indeterminate when `value` is undefined. */
export function Progress({ label, value, valueLabel, tone = 'primary', className }: ProgressProps) {
  return (
    <ProgressBar
      value={value}
      isIndeterminate={value === undefined}
      valueLabel={valueLabel}
      className={cx('flex flex-col gap-1 w-full', className)}
    >
      {({ percentage, valueText, isIndeterminate }) => (
        <>
          <div className="flex justify-between gap-2 text-xs">
            <Label className="text-ink truncate">{label}</Label>
            <span className="text-muted whitespace-nowrap">{valueLabel ?? valueText}</span>
          </div>
          <div className="h-1.5 rounded-full bg-hover overflow-hidden" aria-hidden="true">
            <div
              className={cx('h-full rounded-full transition-[width]', barTone[tone], isIndeterminate && 'w-1/3 animate-pulse')}
              style={isIndeterminate ? undefined : { width: `${percentage ?? 0}%` }}
            />
          </div>
        </>
      )}
    </ProgressBar>
  );
}
