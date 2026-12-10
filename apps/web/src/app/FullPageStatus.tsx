import { Spinner } from '@dms/ui';

/** Centered spinner for boot / redirect states, inside a main landmark. */
export function FullPageStatus({ label }: { label: string }) {
  return (
    <main id="main" className="min-h-dvh flex flex-col items-center justify-center gap-3 bg-canvas">
      <Spinner label={label} size={28} />
      <p className="m-0 text-muted" aria-hidden="true">
        {label}
      </p>
    </main>
  );
}
