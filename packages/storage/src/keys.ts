/**
 * Tenant-scoped object keys (D-14, D-36).
 *
 * Every object the application writes lives under `tenants/<tenantId>/...`, optionally behind a
 * volume prefix. `TenantKey` is a branded string that can only be produced by this module, so a
 * `BlobStore` call with a hand-built key does not type-check. Adapters re-validate at runtime.
 */

declare const tenantKeyBrand: unique symbol;

/** An object key that is guaranteed to sit under `[<volumePrefix>/]tenants/<tenantId>/`. */
export type TenantKey = string & { readonly [tenantKeyBrand]: true };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._=-]{0,199}$/;
const PREFIX_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;
const KEY_RE =
  /^(?:(?<prefix>[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*)\/)?tenants\/(?<tenantId>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(?<rest>.+)$/;

export class InvalidKeyError extends Error {
  override readonly name = 'InvalidKeyError';
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function assertSha256Hex(sha256: string): void {
  if (!SHA256_RE.test(sha256)) throw new InvalidKeyError(`not a lowercase sha256 hex digest: ${sha256}`);
}

function assertSegment(segment: string): void {
  if (!SEGMENT_RE.test(segment) || segment === '.' || segment === '..') {
    throw new InvalidKeyError(`invalid key segment: ${JSON.stringify(segment)}`);
  }
}

export interface TenantKeysOptions {
  /** Volume prefix (D-14 `<volume prefix>`), e.g. `primary`; no leading/trailing slash. */
  volumePrefix?: string;
}

/**
 * Builds keys for one tenant. Layout:
 *
 * | builder              | key                                                     |
 * |----------------------|---------------------------------------------------------|
 * | `blob(sha)`          | `tenants/<t>/sha256/ab/cd/<sha>` (CAS: primary, derived) |
 * | `staging(uploadId)`  | `tenants/<t>/uploads/<uploadId>`                        |
 * | `quarantine(id)`     | `tenants/<t>/quarantine/<id>`                           |
 * | `auditAnchor(name)`  | `tenants/<t>/audit-anchors/<name>`                      |
 * | `path(...segments)`  | `tenants/<t>/<seg>/<seg>/...`                           |
 */
export class TenantKeys {
  readonly tenantId: string;
  private readonly root: string;

  constructor(tenantId: string, options: TenantKeysOptions = {}) {
    if (!isUuid(tenantId)) throw new InvalidKeyError(`tenantId must be a lowercase UUID: ${tenantId}`);
    const prefix = options.volumePrefix;
    if (prefix !== undefined && prefix !== '' && !PREFIX_RE.test(prefix)) {
      throw new InvalidKeyError(`invalid volume prefix: ${JSON.stringify(prefix)}`);
    }
    this.tenantId = tenantId;
    this.root = `${prefix ? `${prefix}/` : ''}tenants/${tenantId}/`;
  }

  /** Content-addressed blob key (originals in `primary`, renditions in `derived`). */
  blob(sha256: string): TenantKey {
    assertSha256Hex(sha256);
    return `${this.root}sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}` as TenantKey;
  }

  /** Staging object for an upload (presigned PUT / multipart target). */
  staging(uploadId: string): TenantKey {
    assertSegment(uploadId);
    return `${this.root}uploads/${uploadId}` as TenantKey;
  }

  /** Quarantined object (malware hit); `id` is usually the upload id or sha256. */
  quarantine(id: string): TenantKey {
    assertSegment(id);
    return `${this.root}quarantine/${id}` as TenantKey;
  }

  /** Nightly audit chain anchor (D-37). */
  auditAnchor(name: string): TenantKey {
    assertSegment(name);
    return `${this.root}audit-anchors/${name}` as TenantKey;
  }

  /** Escape hatch for other tenant-scoped layouts; every segment is validated. */
  path(...segments: string[]): TenantKey {
    if (segments.length === 0) throw new InvalidKeyError('path() needs at least one segment');
    segments.forEach(assertSegment);
    return `${this.root}${segments.join('/')}` as TenantKey;
  }
}

export function tenantKeys(tenantId: string, options?: TenantKeysOptions): TenantKeys {
  return new TenantKeys(tenantId, options);
}

export interface ParsedTenantKey {
  volumePrefix: string | undefined;
  tenantId: string;
  /** Part after `tenants/<tenantId>/`. */
  rest: string;
}

/** Parses and validates a key; throws `InvalidKeyError` if it is not tenant-scoped. */
export function parseTenantKey(key: string): ParsedTenantKey {
  const m = KEY_RE.exec(key);
  if (!m?.groups) throw new InvalidKeyError(`key is not under tenants/<uuid>/: ${key}`);
  const rest = m.groups['rest'] as string;
  rest.split('/').forEach(assertSegment);
  return { volumePrefix: m.groups['prefix'], tenantId: m.groups['tenantId'] as string, rest };
}

/** Runtime guard used by adapters: narrows a string to `TenantKey` or throws. */
export function assertTenantKey(key: string): asserts key is TenantKey {
  parseTenantKey(key);
}
