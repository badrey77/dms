export type ViewerTab = 'info' | 'metadata' | 'versions' | 'activity';

export const VIEWER_TABS: readonly ViewerTab[] = ['info', 'metadata', 'versions', 'activity'];

/** Viewer URL: `/documents/:id?v=<versionNo>&page=<n>&tab=<tab>` (v absent = current version). */
export function documentHref(id: string, opts: { version?: number | null; page?: number | null; tab?: ViewerTab | null } = {}): string {
  const q = new URLSearchParams();
  if (opts.version) q.set('v', String(opts.version));
  if (opts.page && opts.page > 1) q.set('page', String(opts.page));
  if (opts.tab && opts.tab !== 'info') q.set('tab', opts.tab);
  const s = q.toString();
  return `/documents/${encodeURIComponent(id)}${s ? `?${s}` : ''}`;
}
