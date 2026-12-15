import type { AdminUser, GroupRef, PrincipalType, Role, RoleRef, UserSummary } from '../generated/model';
import type { Permission, Right } from '../phase2/types';
import { PERMISSION_NAMES } from '../phase2/types';

/**
 * Mock identity directory per tenant, mirroring the Phase 2 demo seed (MASTER_PLAN §4.0 demo users):
 *   acme:   admin (admin role), alice (finance, hr), bob (hr), ivan (no roles), maria (finance), rita (records-manager),
 *           audrey (auditor)
 *   globex: gina (admin role), gary
 * The signed-in mock user is chosen on the mock login page (localStorage `dms.mock.user.<slug>` = username).
 */

export interface MockUser {
  user: UserSummary;
  username: string;
  /** Group ids. */
  groups: string[];
  /** Role ids. */
  roles: string[];
  /** `invited`: pre-provisioned by `POST /users/invitations` (Phase 5), until the first sign-in. */
  status: 'active' | 'disabled' | 'invited';
  lastLoginAt: string | null;
}

export interface MockGroup {
  id: string;
  name: string;
}

export interface MockDirectory {
  users: MockUser[];
  groups: MockGroup[];
  roles: Role[];
}

const uid = (suffix: string) => `0190f2a0-0000-7000-8000-${suffix.padStart(12, '0')}`;

/** Fixed ids so tests and stories can refer to them. */
export const MOCK_IDS = {
  alice: uid('a11c'),
  bob: uid('b0b'),
  admin: uid('ad01'),
  ivan: uid('1fa0'),
  maria: uid('3a41a'),
  rita: uid('417a'),
  audrey: uid('a0d1e'),
  gina: uid('9172'),
  gary: uid('9a41'),
  groupFinance: uid('6f10'),
  groupHr: uid('6f20'),
  roleAdmin: uid('70a1'),
  roleIndexer: uid('70a2'),
  roleRecords: uid('70a3'),
  roleAuditor: uid('70a4'),
} as const;

const ALL_PERMISSIONS: Permission[] = [...PERMISSION_NAMES];

function systemRoles(): Role[] {
  return [
    {
      id: MOCK_IDS.roleAdmin,
      key: 'admin',
      name: 'Administrator',
      description: 'Manages users, roles, templates and the pipeline. Does not bypass document permissions.',
      system: true,
      // CORE SYSTEM_ROLES (phase2-interfaces.md §1).
      permissions: ALL_PERMISSIONS.filter((p) => !p.startsWith('records.') && p !== 'audit.export'),
      userCount: 0,
      rowVersion: 1,
    },
    {
      id: MOCK_IDS.roleIndexer,
      key: 'indexer',
      name: 'Indexer',
      description: 'Works the review queue.',
      system: true,
      permissions: ['capture.review'],
      userCount: 0,
      rowVersion: 1,
    },
    {
      id: MOCK_IDS.roleRecords,
      key: 'records-manager',
      name: 'Records manager',
      description: 'Retention schedules, legal holds and dispositions.',
      system: true,
      permissions: ['records.manage', 'records.legal_hold', 'records.dispose_approve'],
      userCount: 0,
      rowVersion: 1,
    },
    {
      id: MOCK_IDS.roleAuditor,
      key: 'auditor',
      name: 'Auditor',
      description: 'Reads and exports the audit log.',
      system: true,
      permissions: ['audit.read', 'audit.export', 'ingest.read'],
      userCount: 0,
      rowVersion: 1,
    },
  ];
}

function person(id: string, username: string, displayName: string, domain: string, groups: string[] = [], roles: string[] = []): MockUser {
  return {
    user: { id, displayName, email: `${username}@${domain}` },
    username,
    groups,
    roles,
    status: 'active',
    lastLoginAt: '2026-12-01T08:00:00.000Z',
  };
}

export function buildDirectory(slug: string): MockDirectory {
  const groups: MockGroup[] = [
    { id: MOCK_IDS.groupFinance, name: 'finance' },
    { id: MOCK_IDS.groupHr, name: 'hr' },
  ];
  if (slug === 'globex') {
    return {
      groups,
      roles: systemRoles(),
      users: [
        person(MOCK_IDS.gina, 'gina', 'Gina Rossi', 'globex.test', [MOCK_IDS.groupFinance], [MOCK_IDS.roleAdmin]),
        person(MOCK_IDS.gary, 'gary', 'Gary Green', 'globex.test', [MOCK_IDS.groupHr]),
      ],
    };
  }
  if (slug !== 'acme') {
    return { groups, roles: systemRoles(), users: [person(uid('5005'), 'sam', 'Sam Suspended', `${slug}.test`)] };
  }
  return {
    groups,
    roles: systemRoles(),
    users: [
      person(MOCK_IDS.alice, 'alice', 'Alice Martin', 'acme.test', [MOCK_IDS.groupFinance, MOCK_IDS.groupHr]),
      person(MOCK_IDS.bob, 'bob', 'Bob Brown', 'acme.test', [MOCK_IDS.groupHr]),
      person(MOCK_IDS.admin, 'admin', 'Ada Admin', 'acme.test', [], [MOCK_IDS.roleAdmin]),
      person(MOCK_IDS.ivan, 'ivan', 'Ivan Indexer', 'acme.test'),
      person(MOCK_IDS.maria, 'maria', 'Maria Garcia', 'acme.test', [MOCK_IDS.groupFinance]),
      person(MOCK_IDS.rita, 'rita', 'Rita Records', 'acme.test', [], [MOCK_IDS.roleRecords]),
      person(MOCK_IDS.audrey, 'audrey', 'Audrey Auditor', 'acme.test', [], [MOCK_IDS.roleAuditor]),
    ],
  };
}

/** The (type, id) pairs an ACL entry can match for this user (D-02: user, groups, roles, everyone). */
export function principalKeys(u: MockUser): Set<string> {
  return new Set([`user:${u.user.id}`, ...u.groups.map((g) => `group:${g}`), ...u.roles.map((r) => `role:${r}`), 'everyone:']);
}

export const principalKey = (type: PrincipalType, id: string | null) => `${type}:${type === 'everyone' ? '' : (id ?? '')}`;

export function permissionsOf(dir: MockDirectory, u: MockUser): string[] {
  const set = new Set<string>();
  for (const rid of u.roles) for (const p of dir.roles.find((r) => r.id === rid)?.permissions ?? []) set.add(p);
  return [...set];
}

export function roleRefsOf(dir: MockDirectory, u: MockUser): RoleRef[] {
  return u.roles.flatMap((rid) => {
    const r = dir.roles.find((x) => x.id === rid);
    return r ? [{ id: r.id, key: r.key, name: r.name }] : [];
  });
}

export function groupRefsOf(dir: MockDirectory, u: MockUser): GroupRef[] {
  return u.groups.map((g) => ({ id: g, name: dir.groups.find((x) => x.id === g)?.name ?? g, source: 'idp' as const }));
}

export function toAdminUser(dir: MockDirectory, u: MockUser): AdminUser {
  return {
    id: u.user.id,
    displayName: u.user.displayName,
    email: u.user.email ?? null,
    // `invited` (Phase 5) is not in the generated union yet; the web app reads it through `InvitedUser`.
    status: u.status as AdminUser['status'],
    roles: roleRefsOf(dir, u),
    groups: groupRefsOf(dir, u),
    permissions: permissionsOf(dir, u),
    lastLoginAt: u.lastLoginAt,
    createdAt: '2026-11-01T08:00:00.000Z',
    deactivatedAt: null,
    rowVersion: 1,
  };
}

export function withUserCounts(dir: MockDirectory): Role[] {
  return dir.roles.map((r) => ({ ...r, userCount: dir.users.filter((u) => u.roles.includes(r.id)).length }));
}

export type StoredEntry = { type: PrincipalType; id: string | null; rights: Right[] };

export function principalName(dir: MockDirectory, type: PrincipalType, id: string | null): string {
  if (type === 'everyone') return 'All users';
  if (type === 'user') return dir.users.find((u) => u.user.id === id)?.user.displayName ?? 'Unknown user';
  if (type === 'group') return dir.groups.find((g) => g.id === id)?.name ?? 'Unknown group';
  return dir.roles.find((r) => r.id === id)?.name ?? 'Unknown role';
}
