/** ETag helpers (D-22): `row_version` → weak ETag `W/"<n>"`; `If-Match` is required on mutations. */

export function toETag(rowVersion: number): string {
  return `W/"${rowVersion}"`;
}

/** Parse an ETag (weak or strong) back to a row version; null when it is not one of ours. */
export function parseETag(etag: string | undefined | null): number | null {
  if (!etag) return null;
  const m = /^(?:W\/)?"(\d+)"$/.exec(etag.trim());
  return m ? Number(m[1]) : null;
}

export type IfMatchResult =
  { kind: 'missing' } | { kind: 'any' } | { kind: 'versions'; versions: number[] };

/** Parse an `If-Match` header: missing (→ 428), `*`, or a list of our ETags. */
export function parseIfMatch(header: string | undefined | null): IfMatchResult {
  if (header === undefined || header === null || header.trim() === '') return { kind: 'missing' };
  if (header.trim() === '*') return { kind: 'any' };
  const versions = header
    .split(',')
    .map((s) => parseETag(s))
    .filter((v): v is number => v !== null);
  return { kind: 'versions', versions };
}

/** True when `If-Match` allows writing over `rowVersion`. */
export function ifMatchSatisfied(
  header: string | undefined | null,
  rowVersion: number,
): boolean | 'missing' {
  const r = parseIfMatch(header);
  if (r.kind === 'missing') return 'missing';
  return r.kind === 'any' || r.versions.includes(rowVersion);
}
