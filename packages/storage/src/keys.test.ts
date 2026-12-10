import { describe, expect, it } from 'vitest';
import { InvalidKeyError, assertTenantKey, parseTenantKey, tenantKeys } from './keys.js';

const T = '0190a8e2-7c4b-7def-8abc-0123456789ab';
const SHA = 'ab'.repeat(32);

describe('TenantKeys', () => {
  it('builds the D-36 layouts', () => {
    const k = tenantKeys(T);
    expect(k.blob(SHA)).toBe(`tenants/${T}/sha256/ab/ab/${SHA}`);
    expect(k.staging('u1')).toBe(`tenants/${T}/uploads/u1`);
    expect(k.quarantine('u1')).toBe(`tenants/${T}/quarantine/u1`);
    expect(k.auditAnchor('2026-12-10.json')).toBe(`tenants/${T}/audit-anchors/2026-12-10.json`);
    expect(k.path('a', 'b.webp')).toBe(`tenants/${T}/a/b.webp`);
    expect(tenantKeys(T, { volumePrefix: 'vol/primary' }).blob(SHA)).toBe(
      `vol/primary/tenants/${T}/sha256/ab/ab/${SHA}`,
    );
  });

  it('rejects bad input', () => {
    expect(() => tenantKeys('not-a-uuid')).toThrow(InvalidKeyError);
    expect(() => tenantKeys(T.toUpperCase())).toThrow(InvalidKeyError);
    expect(() => tenantKeys(T, { volumePrefix: '/abs' })).toThrow(InvalidKeyError);
    const k = tenantKeys(T);
    expect(() => k.blob('AB'.repeat(32))).toThrow(InvalidKeyError);
    expect(() => k.blob('ab')).toThrow(InvalidKeyError);
    expect(() => k.staging('a/b')).toThrow(InvalidKeyError);
    expect(() => k.path('..')).toThrow(InvalidKeyError);
    expect(() => k.path('.hidden')).toThrow(InvalidKeyError);
    expect(() => k.path()).toThrow(InvalidKeyError);
  });

  it('parses keys and refuses non-tenant keys', () => {
    expect(parseTenantKey(`p/tenants/${T}/sha256/ab/ab/${SHA}`)).toEqual({
      volumePrefix: 'p',
      tenantId: T,
      rest: `sha256/ab/ab/${SHA}`,
    });
    expect(parseTenantKey(tenantKeys(T).staging('x')).volumePrefix).toBeUndefined();
    const bad = [
      `tenants/${T}`,
      `tenants/${T}/`,
      'tenants/x/a',
      `x/../tenants/${T}/a`,
      `tenants/${T}/a/../b`,
      `tenants/${T}//a`,
    ];
    for (const key of bad) expect(() => assertTenantKey(key), key).toThrow(InvalidKeyError);
  });
});
