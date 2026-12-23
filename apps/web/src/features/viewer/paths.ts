export type ViewerTab = 'info' | 'metadata' | 'versions' | 'annotations' | 'workflow' | 'records' | 'activity';

export const VIEWER_TABS: readonly ViewerTab[] = ['info', 'metadata', 'versions', 'annotations', 'workflow', 'records', 'activity'];

/** Viewer URL: `/documents/:id?v=<versionNo>&page=<n>&tab=<tab>&find=<text>` (v absent = current version). */
export function documentHref(
  id: string,
  opts: { version?: number | null; page?: number | null; tab?: ViewerTab | null; find?: string | null } = {},
): string {
  const q = new URLSearchParams();
  if (opts.version) q.set('v', String(opts.version));
  if (opts.page && opts.page > 1) q.set('page', String(opts.page));
  if (opts.tab && opts.tab !== 'info') q.set('tab', opts.tab);
  if (opts.find) q.set('find', opts.find);
  const s = q.toString();
  return `/documents/${encodeURIComponent(id)}${s ? `?${s}` : ''}`;
}

/** Version compare S6: `/documents/:id/versions/compare?a=&b=` (two version numbers). */
export function compareHref(id: string, a: number, b: number): string {
  return `/documents/${encodeURIComponent(id)}/versions/compare?a=${a}&b=${b}`;
}
