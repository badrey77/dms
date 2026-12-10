import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Layout for pages rendered without a session or tenant (workspace not found/suspended, signed out, offline at
 * boot). Keeps landmarks (banner + main) so axe's region rules pass.
 */
export function StandaloneLayout({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="min-h-dvh flex flex-col bg-canvas">
      <header className="h-14 flex items-center px-4 border-b border-subtle bg-surface">
        <span className="label-mono text-ink">{t('app.name')}</span>
        <span className="ml-2 text-muted">{t('app.productName')}</span>
      </header>
      <main id="main" tabIndex={-1} className="flex-1 flex items-start justify-center pt-16 px-4 outline-none">
        <div className="w-full max-w-xl bg-surface border border-subtle rounded-card">{children}</div>
      </main>
    </div>
  );
}
