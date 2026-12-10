import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  error: Error | null;
}

/**
 * Last-resort boundary around the whole app (errors outside the router, e.g. in providers). Deliberately plain:
 * it must render even if i18n or the design system failed.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Unhandled UI error', error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <main id="main" className="min-h-dvh flex flex-col items-center justify-center gap-4 p-6 text-center bg-canvas">
        <h1 className="m-0 text-xl font-semibold text-ink">Something went wrong</h1>
        <p className="m-0 text-fg">An unexpected error occurred. Reload the page to continue.</p>
        <button
          type="button"
          className="h-control px-3 rounded-control bg-primary text-white border border-primary cursor-pointer"
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
      </main>
    );
  }
}
