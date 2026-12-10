import { Sealer } from '@dms/auth';
import { newId } from '@dms/contracts';
import { Db, type Tx } from '@dms/db';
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
      `insert into tenant (id, slug, name, status, oidc_issuer, oidc_client_id, oidc_client_secret_ref) values ($1,$2,$3,$4,$5,$6,$7)`,
      [id, o.slug, name, o.status ?? 'active', o.issuer, o.clientId ?? 'dms-web', secretRef],
    );
    await platform.query(`insert into tenant_domain (domain, tenant_id, kind, verified_at) values ($1, $2, 'subdomain', now())`, [domain, id]);
    await platform.query(`insert into tenant_quota (tenant_id) values ($1)`, [id]);
    await platform.query('commit');
  } finally {
    await platform.end();
  }
  const db = Db.connect({ connectionString: o.apiUrl, max: 1 });
  try {
    const rootFolderId = await db.tx({ tenantId: id }, async (trx) => {
      const aclId = newId();
      const rootId = newId();
      await trx.insertInto('acl').values({ tenant_id: id, id: aclId, name: 'Root' }).execute();
      await trx
        .insertInto('acl_entry')
        .values({ tenant_id: id, id: newId(), acl_id: aclId, principal_type: 'everyone', principal_id: null, allow_mask: 8191 })
        .execute();
      await trx
        .insertInto('folder')
        .values({ tenant_id: id, id: rootId, parent_id: null, name, path: rootId.replaceAll('-', ''), acl_id: aclId })
        .execute();
      return rootId;
    });
    return {
      id,
      slug: o.slug,
      name,
      domain,
      issuer: o.issuer,
      rootFolderId,
      withTenant: async (fn, userId) => {
        const d = Db.connect({ connectionString: o.apiUrl, max: 1 });
        try {
          return await d.tx(userId ? { tenantId: id, userId } : { tenantId: id }, fn);
        } finally {
          await d.destroy();
        }
      },
    };
  } finally {
    await db.destroy();
  }
}
