import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { PERMISSION_KEYS, ROLE_KEY_RE, SYSTEM_ROLES, SYSTEM_ROLE_KEYS, isPermission, isSystemRole, permissionsOf } from './iam.js';
import {
  BREAK_GLASS_MASK,
  isSameOrDescendantPath,
  principalSet,
  principalSetKey,
  repath,
  withBreakGlass,
} from './acl.js';
import { ALL_RIGHTS, Rights } from './rights.js';

describe('permissions and system roles (D-16)', () => {
  it('has the 4 system roles with catalogue permissions only', () => {
    expect(SYSTEM_ROLE_KEYS).toEqual(['admin', 'indexer', 'records-manager', 'auditor']);
    for (const r of SYSTEM_ROLES) {
      expect(r.key).toMatch(ROLE_KEY_RE);
      for (const p of r.permissions) expect(isPermission(p)).toBe(true);
    }
    expect(isSystemRole('admin')).toBe(true);
    expect(isSystemRole('finance-lead')).toBe(false);
    expect(isPermission('nope')).toBe(false);
  });

  it('permissionsOf is the catalogue-ordered union and drops unknown strings', () => {
    expect(permissionsOf([{ permissions: ['audit.read', 'nope'] }, { permissions: ['admin.users', 'audit.read'] }])).toEqual(['admin.users', 'audit.read']);
    expect(permissionsOf([])).toEqual([]);
    fc.assert(
      fc.property(fc.array(fc.subarray(PERMISSION_KEYS)), (sets) => {
        const out = permissionsOf(sets.map((permissions) => ({ permissions })));
        expect(new Set(out)).toEqual(new Set(sets.flat()));
      }),
    );
  });

  it('auditor reads the audit log but administers nothing', () => {
    const auditor = SYSTEM_ROLES.find((r) => r.key === 'auditor')!;
    expect(auditor.permissions).toContain('audit.read');
    expect(auditor.permissions.some((p) => p.startsWith('admin.'))).toBe(false);
  });
});

describe('principal set key, break-glass, paths', () => {
  it('principal set key ignores group/role order', () => {
    expect(principalSetKey(principalSet('u', ['b', 'a'], ['r2', 'r1']))).toBe(principalSetKey(principalSet('u', ['a', 'b'], ['r1', 'r2'])));
    expect(principalSetKey(principalSet('u'))).not.toBe(principalSetKey(principalSet('v')));
  });

  it('break-glass adds read rights only when granted', () => {
    expect(withBreakGlass(0, false)).toBe(0);
    expect(withBreakGlass(0, true)).toBe(BREAK_GLASS_MASK);
    expect(withBreakGlass(Rights.EDIT_META, true) & Rights.EDIT_META).toBe(Rights.EDIT_META);
    expect(withBreakGlass(ALL_RIGHTS | (1 << 20), false)).toBe(ALL_RIGHTS);
  });

  it('descendant paths and repath', () => {
    expect(isSameOrDescendantPath('a.b', 'a.b')).toBe(true);
    expect(isSameOrDescendantPath('a.b.c', 'a.b')).toBe(true);
    expect(isSameOrDescendantPath('a.bc', 'a.b')).toBe(false);
    expect(isSameOrDescendantPath('a', 'a.b')).toBe(false);
    expect(repath('r.a.b.c', 'r.a.b', 'r.x.b')).toBe('r.x.b.c');
    expect(repath('r.a.b', 'r.a.b', 'r.x.b')).toBe('r.x.b');
    expect(() => repath('r.z', 'r.a', 'r.b')).toThrow();
  });
});
