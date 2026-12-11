import { Injectable } from '@nestjs/common';
import type { Principal, PrincipalType } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import type { SqlBool } from 'kysely';
import { TenantDb } from '../platform/database.js';

export const EVERYONE_LABEL = 'All users';

export interface PrincipalKey {
  type: PrincipalType;
  id: string | null;
}

const keyOf = (p: PrincipalKey) => `${p.type}:${p.id ?? ''}`;

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Principals (T2.04): search for the ACL dialog, and display data for ACL entries. */
@Injectable()
export class PrincipalsService {
  constructor(private readonly db: TenantDb) {}

  async search(q: string, types: readonly PrincipalType[], limit: number): Promise<Principal[]> {
    return this.db.read(async (trx) => {
      const out: Principal[] = [];
      const pat = likePattern(q.toLowerCase());
      const ql = q.trim().toLowerCase();
      if (types.includes('everyone') && (!ql || 'all users everyone authenticated'.includes(ql))) out.push(everyone());
      if (types.includes('user')) {
        const rows = await trx
          .selectFrom('user')
          .select(['id', 'display_name', 'email', 'status'])
          .where(sql<SqlBool>`(lower(display_name) like ${pat} or lower(coalesce(email::text, '')) like ${pat} or lower(oidc_subject) = ${ql})`)
          .orderBy(sql`lower(display_name)`)
          .limit(limit)
          .execute();
        for (const r of rows) out.push({ type: 'user', id: r.id, displayName: r.display_name, secondary: r.email, status: r.status === 'disabled' ? 'disabled' : 'active' });
      }
      if (types.includes('group')) {
        const rows = await trx.selectFrom('group').select(['id', 'name', 'source']).where(sql<SqlBool>`lower(name) like ${pat}`).orderBy(sql`lower(name)`).limit(limit).execute();
        for (const r of rows) out.push({ type: 'group', id: r.id, displayName: r.name, secondary: r.source, status: null });
      }
      if (types.includes('role')) {
        const rows = await trx
          .selectFrom('role')
          .select(['id', 'name', 'key'])
          .where(sql<SqlBool>`(lower(name) like ${pat} or key like ${pat})`)
          .orderBy('key')
          .limit(limit)
          .execute();
        for (const r of rows) out.push({ type: 'role', id: r.id, displayName: r.name, secondary: r.key, status: null });
      }
      return out.slice(0, limit * types.length);
    });
  }

  /** Display data for principals (unknown ids → "Unknown <type>"). */
  async resolve(trx: Tx, keys: readonly PrincipalKey[]): Promise<Map<string, Principal>> {
    const out = await this.lookup(trx, keys);
    for (const k of keys) {
      const key = keyOf(k);
      if (out.has(key)) continue;
      out.set(key, k.type === 'everyone' ? everyone() : { type: k.type, id: k.id, displayName: `Unknown ${k.type}`, secondary: null, status: null });
    }
    return out;
  }

  /** Principals of ACL entries that do not exist in the tenant. */
  async missing(trx: Tx, keys: readonly PrincipalKey[]): Promise<PrincipalKey[]> {
    const found = await this.lookup(trx, keys);
    return keys.filter((k) => k.type !== 'everyone' && !found.has(keyOf(k)));
  }

  private async lookup(trx: Tx, keys: readonly PrincipalKey[]): Promise<Map<string, Principal>> {
    const out = new Map<string, Principal>();
    const ids = (t: PrincipalType) => [...new Set(keys.filter((k) => k.type === t && k.id).map((k) => k.id!))];
    const users = ids('user');
    if (users.length) {
      for (const r of await trx.selectFrom('user').select(['id', 'display_name', 'email', 'status']).where('id', 'in', users).execute()) {
        out.set(`user:${r.id}`, { type: 'user', id: r.id, displayName: r.display_name, secondary: r.email, status: r.status === 'disabled' ? 'disabled' : 'active' });
      }
    }
    const groups = ids('group');
    if (groups.length) {
      for (const r of await trx.selectFrom('group').select(['id', 'name', 'source']).where('id', 'in', groups).execute()) {
        out.set(`group:${r.id}`, { type: 'group', id: r.id, displayName: r.name, secondary: r.source, status: null });
      }
    }
    const roles = ids('role');
    if (roles.length) {
      for (const r of await trx.selectFrom('role').select(['id', 'name', 'key']).where('id', 'in', roles).execute()) {
        out.set(`role:${r.id}`, { type: 'role', id: r.id, displayName: r.name, secondary: r.key, status: null });
      }
    }
    return out;
  }

  static key(p: PrincipalKey): string {
    return keyOf(p);
  }
}

function everyone(): Principal {
  return { type: 'everyone', id: null, displayName: EVERYONE_LABEL, secondary: null, status: null };
}
