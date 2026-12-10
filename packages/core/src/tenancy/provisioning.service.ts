import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomToken, rewriteUrl } from '@dms/auth';
import { tenantOrigins, type Env } from '@dms/config';
import { newId } from '@dms/contracts';
import { TenantProvisioned, createEvent } from '@dms/contracts/events';
import { DatabaseService } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { FoldersService } from '../repository/folders.service.js';
import { KeycloakAdmin, type KcUser } from './keycloak-admin.js';
import { PlatformDbService } from './platform-db.js';
import { loadRealmTemplate, renderRealmTemplate } from './realm-template.js';
import { SecretRefs } from './secret-refs.js';
import { TenantDirectory } from './tenant-directory.service.js';
import { validateSlug } from './types.js';

export const WEB_CLIENT_ID = 'dms-web';

export interface BrokeredOidcIdp {
  /** Issuer of the tenant's corporate IdP, e.g. http://auth.localhost:8180/realms/ext-globex. */
  issuer: string;
  clientId: string;
  clientSecret: string;
  alias?: string;
  displayName?: string;
}

export interface ProvisionTenantInput {
  slug: string;
  name: string;
  adminEmail?: string;
  idp?: BrokeredOidcIdp;
  /** Dev/demo only: local accounts created in the tenant realm. */
  localUsers?: KcUser[];
  actor?: string;
}

export interface ProvisionResult {
  tenantId: string;
  slug: string;
  realm: string;
  issuer: string;
  domain: string;
  rootFolderId: string;
  /** Which steps changed something; all false on an idempotent re-run. */
  changed: { tenant: boolean; realm: boolean; idp: boolean; users: string[]; root: boolean; activated: boolean };
}

/**
 * Tenant provisioning (D-39), idempotent, Phase 0 subset:
 *   1. tenant + tenant_domain (+ default quota) rows
 *   2. Keycloak realm `t-<slug>` from the template (optionally brokering the tenant's OIDC IdP), client secret ref
 *   3. KMS key: skipped in dev (Phase 7)
 *   4. seed in the tenant's context: root ACL + root folder named after the tenant
 *   5. admin invitation: Phase 7 (the admin email is recorded)
 *   6. `tenant.provisioned` recorded in platform_audit_event (the outbox arrives with T1.04)
 */
@Injectable()
export class ProvisioningService {
  readonly #log = new Logger('Provisioning');

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly keycloak: KeycloakAdmin,
    private readonly secrets: SecretRefs,
    private readonly directory: TenantDirectory,
  ) {}

  realmName(slug: string): string {
    return `t-${slug}`;
  }

  issuerFor(slug: string): string {
    return `${this.env.KEYCLOAK_PUBLIC_URL.replace(/\/$/, '')}/realms/${this.realmName(slug)}`;
  }

  async provision(input: ProvisionTenantInput): Promise<ProvisionResult> {
    const slug = input.slug.trim().toLowerCase();
    const bad = validateSlug(slug);
    if (bad) throw new AppError('VALIDATION_FAILED', `Invalid slug: ${bad}`);
    if (!input.name.trim()) throw new AppError('VALIDATION_FAILED', 'Tenant name is required');
    const realm = this.realmName(slug);
    const issuer = this.issuerFor(slug);
    const domain = `${slug}.${this.env.BASE_DOMAIN}`.toLowerCase();
    const changed: ProvisionResult['changed'] = { tenant: false, realm: false, idp: false, users: [], root: false, activated: false };

    // 1. rows
    const tenant = await this.platform.platformTx(async (trx) => {
      let t = await trx.selectFrom('tenant').selectAll().where('slug', '=', slug).forUpdate().executeTakeFirst();
      if (!t) {
        t = await trx
          .insertInto('tenant')
          .values({
            id: newId(),
            slug,
            name: input.name.trim(),
            status: 'provisioning',
            settings: JSON.stringify({ adminEmail: input.adminEmail ?? null }),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        changed.tenant = true;
      } else if (t.status === 'deleting' || t.status === 'deleted') {
        throw new AppError('CONFLICT', `Tenant ${slug} is ${t.status}`);
      }
      const d = await trx
        .insertInto('tenant_domain')
        .values({ domain, tenant_id: t.id, kind: 'subdomain', verified_at: new Date() })
        .onConflict((oc) => oc.column('domain').doNothing())
        .returning('domain')
        .executeTakeFirst();
      if (d) changed.tenant = true;
      const owner = await trx.selectFrom('tenant_domain').select('tenant_id').where('domain', '=', domain).executeTakeFirstOrThrow();
      if (owner.tenant_id !== t.id) throw new AppError('CONFLICT', `Domain ${domain} belongs to another tenant`);
      await trx.insertInto('tenant_quota').values({ tenant_id: t.id }).onConflict((oc) => oc.column('tenant_id').doNothing()).execute();
      return t;
    });

    // 2. Keycloak realm + client secret reference
    let clientSecret: string | null = null;
    if (await this.keycloak.realmExists(realm)) {
      clientSecret = await this.keycloak.clientSecret(realm, WEB_CLIENT_ID);
      if (!clientSecret) throw new AppError('CONFLICT', `Realm ${realm} exists without client ${WEB_CLIENT_ID}`);
    } else {
      clientSecret = randomToken(32);
      const template = await loadRealmTemplate();
      await this.keycloak.createRealm(
        renderRealmTemplate(template, {
          slug,
          tenantName: tenant.name,
          clientSecret,
          smtpHost: this.env.KEYCLOAK_SMTP_HOST,
          smtpPort: String(this.env.KEYCLOAK_SMTP_PORT),
          sslRequired: this.env.KEYCLOAK_SSL_REQUIRED ?? 'external',
          origins: tenantOrigins(this.env, slug),
        }),
      );
      changed.realm = true;
    }
    const currentSecret = tenant.oidc_client_secret_ref ? safeResolve(this.secrets, tenant.oidc_client_secret_ref) : null;
    if (tenant.oidc_issuer !== issuer || tenant.oidc_client_id !== WEB_CLIENT_ID || currentSecret !== clientSecret) {
      const ref = this.secrets.toRef(clientSecret);
      await this.platform.platformTx((trx) =>
        trx
          .updateTable('tenant')
          .set({ oidc_issuer: issuer, oidc_client_id: WEB_CLIENT_ID, oidc_client_secret_ref: ref })
          .where('id', '=', tenant.id)
          .execute(),
      );
      changed.tenant = true;
    }

    // 2b. brokered corporate IdP (optional)
    if (input.idp) changed.idp = await this.ensureIdp(tenant.id, realm, input.idp);

    // dev/demo local accounts
    for (const u of input.localUsers ?? []) {
      if (await this.keycloak.ensureUser(realm, u)) changed.users.push(u.username);
    }

    // 4. seed in the tenant's context (RLS applies: dms_api role + app.tenant_id)
    const { rootId, created } = await this.database.db.tx({ tenantId: tenant.id }, (trx) => FoldersService.seedRoot(trx, tenant.id, tenant.name));
    changed.root = created;

    // activate + 6. record tenant.provisioned
    await this.platform.platformTx(async (trx) => {
      const res = await trx
        .updateTable('tenant')
        .set({ status: 'active' })
        .where('id', '=', tenant.id)
        .where('status', '=', 'provisioning')
        .executeTakeFirst();
      if (res.numUpdatedRows > 0n) {
        changed.activated = true;
        const event = createEvent(TenantProvisioned, {
          tenantId: tenant.id,
          actor: { type: 'system', id: input.actor ?? null },
          aggregateId: tenant.id,
          payload: { tenantId: tenant.id, slug, name: tenant.name },
        });
        await trx
          .insertInto('platform_audit_event')
          .values({
            actor_type: 'cli',
            actor_id: input.actor ?? null,
            action: 'tenant.provisioned',
            tenant_id: tenant.id,
            target_type: 'tenant',
            target_id: tenant.id,
            details: JSON.stringify({ event, realm, domain }),
          })
          .execute();
      }
    });
    this.directory.invalidate();
    this.#log.log(`tenant ${slug} provisioned (${JSON.stringify(changed)})`);
    return { tenantId: tenant.id, slug, realm, issuer, domain, rootFolderId: rootId, changed };
  }

  private async ensureIdp(tenantId: string, realm: string, idp: BrokeredOidcIdp): Promise<boolean> {
    const alias = idp.alias ?? 'corporate-sso';
    const displayName = idp.displayName ?? 'Corporate SSO';
    let created = false;
    if (!(await this.keycloak.identityProviderExists(realm, alias))) {
      // Discover the IdP. Keycloak calls its token/JWKS endpoints server-side: when the IdP is our own
      // Keycloak (simulated corporate IdP), those calls must target Keycloak itself, not the browser URL.
      const res = await fetch(rewriteUrl(`${idp.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { from: this.env.KEYCLOAK_PUBLIC_URL, to: this.env.KEYCLOAK_INTERNAL_URL }));
      if (!res.ok) throw new AppError('VALIDATION_FAILED', `Cannot discover IdP ${idp.issuer}: ${res.status}`);
      const meta = (await res.json()) as Record<string, string>;
      const backchannel = (u: string | undefined) =>
        u ? rewriteUrl(rewriteUrl(u, { from: this.env.KEYCLOAK_INTERNAL_URL, to: this.env.KEYCLOAK_PUBLIC_URL }), { from: this.env.KEYCLOAK_PUBLIC_URL, to: this.env.KEYCLOAK_SELF_URL }) : '';
      const browser = (u: string | undefined) => (u ? rewriteUrl(u, { from: this.env.KEYCLOAK_INTERNAL_URL, to: this.env.KEYCLOAK_PUBLIC_URL }) : '');
      await this.keycloak.createIdentityProvider(realm, {
        alias,
        displayName,
        providerId: 'oidc',
        trustEmail: true,
        config: {
          issuer: meta.issuer ?? idp.issuer,
          authorizationUrl: browser(meta.authorization_endpoint),
          tokenUrl: backchannel(meta.token_endpoint),
          jwksUrl: backchannel(meta.jwks_uri),
          userInfoUrl: backchannel(meta.userinfo_endpoint),
          logoutUrl: browser(meta.end_session_endpoint),
          clientId: idp.clientId,
          clientSecret: idp.clientSecret,
          clientAuthMethod: 'client_secret_post',
          defaultScope: 'openid profile email',
          validateSignature: 'true',
          useJwksUrl: 'true',
          pkceEnabled: 'true',
          pkceMethod: 'S256',
          syncMode: 'FORCE',
        },
      });
      created = true;
    }
    await this.platform.platformTx((trx) =>
      trx
        .insertInto('tenant_idp')
        .values({
          id: newId(),
          tenant_id: tenantId,
          kind: 'oidc',
          alias,
          display_name: displayName,
          config: JSON.stringify({ issuer: idp.issuer, clientId: idp.clientId }),
          secret_ref: this.secrets.toRef(idp.clientSecret),
          enabled: true,
          sync_status: 'synced',
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'alias']).doNothing())
        .execute(),
    );
    return created;
  }
}

function safeResolve(secrets: SecretRefs, ref: string): string | null {
  try {
    return secrets.resolve(ref);
  } catch {
    return null;
  }
}
