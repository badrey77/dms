import { EmptyState, Icon, ZonePill } from '@dms/ui';
import { useEffect } from 'react';

/**
 * Platform operator console (platform.<domain>, D-39). Phase 0: empty shell only. Auth (platform realm),
 * tenants, plans/quotas and usage arrive in Phase 7. UI strings move to i18n resources with the first feature.
 */
export function App() {
  useEffect(() => {
    document.title = 'Platform console · DMS';
  }, []);
  return (
    <div className="min-h-dvh flex flex-col bg-canvas">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:px-3 focus:py-2 focus:bg-surface focus:text-ink focus:signature"
      >
        Skip to main content
      </a>
      <header className="h-14 flex items-center gap-3 px-4 bg-surface border-b border-subtle">
        <span className="inline-flex items-center justify-center w-7 h-7 rounded-control bg-ink text-white">
          <Icon name="document" size={16} />
        </span>
        <span className="label-mono text-ink">DMS</span>
        <ZonePill zone="admin">Platform</ZonePill>
      </header>
      <div className="flex flex-1">
        <nav aria-label="Main" className="w-56 border-r border-subtle bg-surface p-3">
          <p className="m-0 label-mono text-muted">Tenants · Plans · Usage</p>
          <p className="m-0 mt-1 text-muted">Available in Phase 7.</p>
        </nav>
        <main id="main" tabIndex={-1} className="flex-1 p-6 outline-none">
          <h1 className="m-0 mb-4 text-xl font-semibold text-ink">Platform console</h1>
          <div className="bg-surface border border-subtle rounded-card">
            <EmptyState
              icon="building"
              title="Nothing here yet"
              description="Tenant provisioning, quotas, usage and support grants arrive in Phase 7."
            />
          </div>
        </main>
      </div>
    </div>
  );
}
