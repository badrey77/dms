import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ERROR_CODES,
  FolderChildrenQuerySchema,
  decodeCursor,
  encodeCursor,
  ifMatchSatisfied,
  newId,
  parseETag,
  problem,
  toETag,
} from './index.js';
import { EventRegistry, TenantProvisioned, createEvent } from './events/index.js';

describe('errors', () => {
  it('builds RFC 9457 problems with stable codes', () => {
    expect(problem('TENANT_SUSPENDED')).toEqual({
      type: 'urn:dms:problem:tenant-suspended',
      title: 'Workspace suspended',
      status: 403,
      code: 'TENANT_SUSPENDED',
    });
    expect(ERROR_CODES.TENANT_NOT_FOUND.status).toBe(404);
    expect(ERROR_CODES.QUOTA_EXCEEDED).toBeDefined();
  });
});

describe('ids', () => {
  it('generates time-ordered UUIDv7', () => {
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });
});

describe('pagination', () => {
  it('round-trips cursors and rejects garbage', () => {
    const schema = z.object({ n: z.string(), id: z.string() });
    const c = encodeCursor({ n: 'a', id: '1' });
    expect(decodeCursor(c, schema)).toEqual({ n: 'a', id: '1' });
    expect(decodeCursor('%%%', schema)).toBeNull();
    expect(decodeCursor(encodeCursor({ x: 1 }), schema)).toBeNull();
  });

  it('defaults and caps limit', () => {
    expect(FolderChildrenQuerySchema.parse({}).limit).toBe(50);
    expect(FolderChildrenQuerySchema.parse({ limit: '10' }).limit).toBe(10);
    expect(() => FolderChildrenQuerySchema.parse({ limit: '500' })).toThrow();
  });
});

describe('etag', () => {
  it('maps row_version to weak ETags and checks If-Match', () => {
    expect(toETag(3)).toBe('W/"3"');
    expect(parseETag('W/"3"')).toBe(3);
    expect(parseETag('"7"')).toBe(7);
    expect(ifMatchSatisfied(undefined, 3)).toBe('missing');
    expect(ifMatchSatisfied('W/"3"', 3)).toBe(true);
    expect(ifMatchSatisfied('W/"2", W/"4"', 3)).toBe(false);
    expect(ifMatchSatisfied('*', 3)).toBe(true);
  });
});

describe('events', () => {
  const T = '0190f1d2-0000-7000-8000-000000000001';
  it('creates and validates envelopes with tenantId (D-17, D-34)', () => {
    const env = createEvent(TenantProvisioned, {
      tenantId: T,
      actor: { type: 'system', id: null },
      aggregateId: T,
      payload: { tenantId: T, slug: 'acme', name: 'Acme Corp' },
    });
    expect(env.type).toBe('tenant.provisioned');
    expect(env.tenantId).toBe(T);
    const reg = new EventRegistry();
    expect(reg.parse(JSON.parse(JSON.stringify(env)))).toEqual(env);
  });

  it('rejects envelopes without a tenant, unknown types and bad payloads', () => {
    const reg = new EventRegistry();
    const base = createEvent(TenantProvisioned, {
      tenantId: T,
      actor: { type: 'system', id: null },
      aggregateId: T,
      payload: { tenantId: T, slug: 'acme', name: 'Acme' },
    });
    expect(() => reg.parse({ ...base, tenantId: null })).toThrow(/tenantId/);
    expect(() => reg.parse({ ...base, type: 'nope.never' })).toThrow(/Unknown/);
    expect(() => reg.parse({ ...base, payload: { tenantId: 'x' } })).toThrow();
    expect(() =>
      createEvent(TenantProvisioned, {
        tenantId: null,
        actor: { type: 'system', id: null },
        aggregateId: T,
        payload: { tenantId: T, slug: 'a', name: 'b' },
      }),
    ).toThrow(/tenantId/);
  });
});
