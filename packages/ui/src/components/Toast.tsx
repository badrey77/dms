import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { cx } from '../utils';
import type { Tone } from './Feedback';
import { Icon } from './Icon';
import { IconButton } from './Button';
import { Progress } from './Feedback';

export interface ToastOptions {
  tone?: Tone;
  title: string;
  description?: string;
  /** ms before auto-dismiss. Defaults: 6000, and never for `danger` (user must dismiss). */
  timeout?: number | null;
  /** A determinate progress bar (bulk operations); update it with `update(id, { progress })`. */
  progress?: { value: number; max: number; label: string };
}

interface ToastEntry extends ToastOptions {
  id: number;
}

interface ToastContextValue {
  toast: (options: ToastOptions) => number;
  /** Replaces the options of a shown toast (progress, title, tone); restarts nothing, a gone toast is ignored. */
  update: (id: number, options: Partial<ToastOptions>) => void;
  dismiss: (id: number) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}

export interface ToastProviderProps {
  children: ReactNode;
  /** Accessible name of the notifications region. */
  label?: string;
  dismissLabel?: string;
}

/**
 * Toast notifications. Messages are rendered inside persistent live regions (polite for info/success/warning,
 * assertive for danger) so screen readers announce them; timers pause while hovered or focused (SC 2.2.1).
 */
export function ToastProvider({ children, label = 'Notifications', dismissLabel = 'Dismiss' }: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastEntry[]>([]);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((all) => all.filter((t) => t.id !== id)), []);
  const toast = useCallback((options: ToastOptions) => {
    const id = nextId.current++;
    setToasts((all) => [...all, { ...options, id }]);
    return id;
  }, []);
  const update = useCallback(
    (id: number, options: Partial<ToastOptions>) => setToasts((all) => all.map((t) => (t.id === id ? { ...t, ...options } : t))),
    [],
  );
  const value = useMemo(() => ({ toast, update, dismiss }), [toast, update, dismiss]);

  const polite = toasts.filter((t) => t.tone !== 'danger');
  const assertive = toasts.filter((t) => t.tone === 'danger');

  return (
    <ToastContext.Provider value={value}>
      {children}
      <section aria-label={label} className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 w-[min(24rem,calc(100vw-2rem))]">
        <div aria-live="polite" aria-relevant="additions" className="flex flex-col gap-2">
          {polite.map((t) => (
            <ToastItem key={t.id} entry={t} onDismiss={dismiss} dismissLabel={dismissLabel} />
          ))}
        </div>
        <div aria-live="assertive" aria-relevant="additions" className="flex flex-col gap-2">
          {assertive.map((t) => (
            <ToastItem key={t.id} entry={t} onDismiss={dismiss} dismissLabel={dismissLabel} />
          ))}
        </div>
      </section>
    </ToastContext.Provider>
  );
}

const toneBar: Record<Tone, string> = {
  info: 'border-l-primary',
  success: 'border-l-success-fill',
  warning: 'border-l-warning-fill',
  danger: 'border-l-danger',
};

function ToastItem({ entry, onDismiss, dismissLabel }: { entry: ToastEntry; onDismiss: (id: number) => void; dismissLabel: string }) {
  const tone = entry.tone ?? 'info';
  const timeout = entry.timeout === undefined ? (tone === 'danger' ? null : 6000) : entry.timeout;
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (timeout == null || paused) return;
    const handle = setTimeout(() => onDismiss(entry.id), timeout);
    return () => clearTimeout(handle);
  }, [timeout, paused, entry.id, onDismiss]);

  return (
    <div
      className={cx('signature bg-surface border-l-8 flex items-start gap-3 p-3 animate-fade-in', toneBar[tone])}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <div className="flex-1 min-w-0">
        <p className="m-0 font-semibold text-ink">{entry.title}</p>
        {entry.description && <p className="m-0 text-fg">{entry.description}</p>}
        {entry.progress && (
          <div className="mt-2">
            <Progress label={entry.progress.label} value={(entry.progress.value / Math.max(1, entry.progress.max)) * 100} valueLabel={`${entry.progress.value} / ${entry.progress.max}`} />
            <span role="status" className="sr-only">
              {entry.progress.label}: {entry.progress.value} / {entry.progress.max}
            </span>
          </div>
        )}
      </div>
      <IconButton aria-label={dismissLabel} onPress={() => onDismiss(entry.id)}>
        <Icon name="close" />
      </IconButton>
    </div>
  );
}
