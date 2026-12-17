import { assertUserQuota } from '../tenancy/quota-check.js';
import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { OidcIdentity } from '@dms/auth';
import { newId, type UserSummary } from '@dms/contracts';
import type { Tx } from '@dms/db';

export interface UserRecord {
  id: string;
  tenantId: string;
  displayName: string;
  email: string | null;
  status: 'active' | 'disabled';
  oidcSubject: string;
}

/** Tenant-owned users (D-32): one row per (tenant, OIDC subject). Provisioned just-in-time (D-08). */
@Injectable()
export class UsersService {
  /** Insert or refresh the user for an identity of this tenant's issuer. Returns the stored row. */
  async upsertFromIdentity(trx: Tx, tenantId: string, identity: OidcIdentity): Promise<UserRecord & { created: boolean }> {
    // D-38: a new user counts against the plan's user cap (known and invited users are not new).
    const known = await trx.selectFrom('user').select('id').where('oidc_subject', '=', identity.subject).executeTakeFirst();
    if (!known) await assertUserQuota(trx);
    const row = await trx
      .insertInto('user')
      .values({
        tenant_id: tenantId,
        id: newId(),
        oidc_issuer: identity.issuer,
        oidc_subject: identity.subject,
        email: identity.email,
        display_name: identity.displayName,
        last_login_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'oidc_subject']).doUpdateSet((eb) => ({
          email: eb.ref('excluded.email'),
          display_name: eb.ref('excluded.display_name'),
          oidc_issuer: eb.ref('excluded.oidc_issuer'),
          last_login_at: eb.ref('excluded.last_login_at'),
        })),
      )
      .returning(['id', 'tenant_id', 'display_name', 'email', 'status', 'oidc_subject', sql<boolean>`(xmax = 0)`.as('created')])
      .executeTakeFirstOrThrow();
    return { ...toRecord(row), created: row.created };
  }

  async findById(trx: Tx, id: string): Promise<UserRecord | undefined> {
    const row = await trx
      .selectFrom('user')
      .select(['id', 'tenant_id', 'display_name', 'email', 'status', 'oidc_subject'])
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? toRecord(row) : undefined;
  }

  /** UserSummary per id (unknown ids get a placeholder, e.g. a user removed later). */
  async summaries(trx: Tx, ids: Iterable<string | null | undefined>): Promise<Map<string, UserSummary>> {
    const wanted = [...new Set([...ids].filter((x): x is string => !!x))];
    const out = new Map<string, UserSummary>();
    if (!wanted.length) return out;
    const rows = await trx.selectFrom('user').select(['id', 'display_name', 'email']).where('id', 'in', wanted).execute();
    for (const r of rows) out.set(r.id, { id: r.id, displayName: r.display_name, email: r.email });
    for (const id of wanted) if (!out.has(id)) out.set(id, { id, displayName: 'Unknown user', email: null });
    return out;
  }

  static summary(u: Pick<UserRecord, 'id' | 'displayName' | 'email'>): UserSummary {
    return { id: u.id, displayName: u.displayName, email: u.email };
  }
}

function toRecord(r: {
  id: string;
  tenant_id: string;
  display_name: string;
  email: string | null;
  status: string;
  oidc_subject: string;
}): UserRecord {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    displayName: r.display_name,
    email: r.email,
    status: r.status === 'disabled' ? 'disabled' : 'active',
    oidcSubject: r.oidc_subject,
  };
}
