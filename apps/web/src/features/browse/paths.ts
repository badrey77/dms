/** Browse URL for a folder; the root is plain `/browse`. */
export function browseHref(folderId: string, rootId?: string): string {
  return folderId === rootId ? '/browse' : `/browse/${encodeURIComponent(folderId)}`;
}
