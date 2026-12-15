import { Sealer } from '@dms/auth';
import { newId } from '@dms/contracts';
import { Db, sql, type Tx } from '@dms/db';
import pg from 'pg';

export interface TestTenant {
  id: string;
  slug: string;
  name: string;
  domain: string;
  issuer: string;
  rootFolderId: string;
  /** Run `fn` in this tenant's RLS context (dms_api). */
  withTenant<T>(fn: (trx: Tx) => Promise<T>, userId?: string): Promise<T>;
  /** Add an entry to the root folder's ACL (Phase 2 root is "everyone: Viewer, admin: Owner"). */
  grantOnRoot(principal: { type: 'user' | 'group' | 'role' | 'everyone'; id?: string | null }, mask: number): Promise<void>;
  /** Give a user a role by key (`admin`, `auditor`, …). */
  assignRole(userId: string, roleKey: string): Promise<void>;
}

export interface CreateTestTenantOptions {
  /** Connection strings: superuser-free roles only. */
  platformUrl: string;
  apiUrl: string;
  slug: string;
  name?: string;
  baseDomain?: string;
  /** OIDC issuer of the tenant (e.g. TestIssuer.issuerFor(`t-${slug}`)). */
  issuer: string;
  clientId?: string;
  clientSecret?: string;
  /** Must equal the app's SECRETS_KEY so the client secret ref resolves. */
  secretsKey: string;
  status?: 'active' | 'suspended' | 'provisioning';
  /** `tenant.settings.adminEmail`: the user with this e-mail becomes admin at first login (T2.01). */
  adminEmail?: string;
  /** Users sign in through this external identity provider (`tenant_idp` row, T5.07: invitations are refused). */
  externalIdp?: { alias: string; displayName: string; kind?: 'oidc' | 'saml' };
}

/**
 * Create a tenant directly in the database (no Keycloak): platform rows through dms_platform, root ACL + folder
 * through dms_api in the tenant's context, exactly like provisioning step 4.
 */
export async function createTestTenant(o: CreateTestTenantOptions): Promise<TestTenant> {
  const id = newId();
  const name = o.name ?? `${o.slug[0]!.toUpperCase()}${o.slug.slice(1)} Corp`;
  const domain = `${o.slug}.${o.baseDomain ?? 'localhost'}`;
  const secretRef = `enc:${new Sealer(o.secretsKey, 'secret-ref').seal(o.clientSecret ?? 'test-secret')}`;
  const platform = new pg.Client({ connectionString: o.platformUrl });
  await platform.connect();
  try {
    await platform.query('begin');
    await platform.query(
      `insert into tenant (id, slug, name, status, oidc_issuer, oidc_client_id, oidc_client_secret_ref, settings) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, o.slug, name, o.status ?? 'active', o.issuer, o.clientId ?? 'dms-web', secretRef, JSON.stringify(o.adminEmail ? { adminEmail: o.adminEmail } : {})],
    );
    await platform.query(`insert into tenant_domain (domain, tenant_id, kind, verified_at) values ($1, $2, 'subdomain', now())`, [domain, id]);
    await platform.query(`insert into tenant_quota (tenant_id) values ($1)`, [id]);
    if (o.externalIdp) {
      await platform.query(`insert into tenant_idp (id, tenant_id, kind, alias, display_name, sync_status) values ($1, $2, $3, $4, $5, 'synced')`, [
        newId(),
        id,
        o.externalIdp.kind ?? 'oidc',
        o.externalIdp.alias,
        o.externalIdp.displayName,
      ]);
    }
    await platform.query('commit');
  } finally {
    await platform.end();
  }
  const db = Db.connect({ connectionString: o.apiUrl, max: 1 });
  try {
    // Same SQL as provisioning (T2.01): system roles, root ACL "everyone: Viewer, admin: Owner", root folder.
    const rootFolderId = await db.tx({ tenantId: id }, async (trx) => {
      const r = await sql<{ id: string }>`select app_seed_tenant_root(${name}) as id`.execute(trx);
      return r.rows[0]!.id;
    });
    const withTenant = async <T>(fn: (trx: Tx) => Promise<T>, userId?: string): Promise<T> => {
      const d = Db.connect({ connectionString: o.apiUrl, max: 1 });
      try {
        return await d.tx(userId ? { tenantId: id, userId } : { tenantId: id }, fn);
      } finally {
        await d.destroy();
      }
    };
    return {
      id,
      slug: o.slug,
      name,
      domain,
      issuer: o.issuer,
      rootFolderId,
      withTenant,
      grantOnRoot: (principal, mask) =>
        withTenant(async (trx) => {
          const root = await trx.selectFrom('folder').select('acl_id').where('id', '=', rootFolderId).executeTakeFirstOrThrow();
          await trx
            .insertInto('acl_entry')
            .values({ tenant_id: id, id: newId(), acl_id: root.acl_id, principal_type: principal.type, principal_id: principal.id ?? null, allow_mask: mask })
            .execute();
          await trx.updateTable('acl').set({ row_version: sql<number>`row_version + 1` }).where('id', '=', root.acl_id).execute();
          await sql`select pg_notify('acl_cache', ${JSON.stringify({ tenantId: id, userId: null })})`.execute(trx);
        }),
      assignRole: (userId, roleKey) =>
        withTenant(async (trx) => {
          const role = await trx.selectFrom('role').select('id').where('key', '=', roleKey).executeTakeFirstOrThrow();
          await trx
            .insertInto('user_role')
            .values({ tenant_id: id, id: newId(), user_id: userId, role_id: role.id })
            .onConflict((c) => c.doNothing())
            .execute();
          await sql`select pg_notify('acl_cache', ${JSON.stringify({ tenantId: id, userId: null })})`.execute(trx);
        }),
    };
  } finally {
    await db.destroy();
  }
}
