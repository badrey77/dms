/** ltree labels for folder paths: the uuid without dashes (CONC §2.2). */
export function pathLabel(id: string): string {
  return id.replaceAll('-', '');
}

export function childPath(parentPath: string, id: string): string {
  return `${parentPath}.${pathLabel(id)}`;
}

/** Human-readable path from ancestor names (root first), e.g. `/Acme Corp/Finance`. */
export function displayPath(names: string[]): string {
  return `/${names.join('/')}`;
}
