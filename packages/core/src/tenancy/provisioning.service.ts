import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomToken } from '@dms/auth';
import { tenantOrigins, type Env } from '@dms/config';
import { newId } from '@dms/contracts';
import { TenantProvisioned, createEvent } from '@dms/contracts/events';
import { sql } from '@dms/db';
import { DatabaseService } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { FoldersService } from '../repository/folders.service.js';
import { discoverOidc, oidcKcConfig } from './idp-config.js';
import { KeycloakAdmin, type KcUser } from './keycloak-admin.js';
import { NOOP_TENANT_KMS, TENANT_KMS_PORT, type TenantKmsPort } from './kms.port.js';
import { Mailer } from './mailer.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { QuotaService } from './quota.service.js';
import { TenantIdentityService, EmailTakenInIdpError } from './tenant-identity.service.js';
import { PlatformDbService } from './platform-db.js';
import { loadRealmTemplate, realmUpgradePatch, renderRealmTemplate } from './realm-template.js';
import { SecretRefs } from './secret-refs.js';
import { TenantDirectory } from './tenant-directory.service.js';
import { validateSlug } from './types.js';

export const WEB_CLIENT_ID = 'dms-web';
/** Same lifetime as user invitations (INVITATION_LIFESPAN_SECONDS). */
const INVITATION_LIFESPAN_SECONDS = 72 * 3600;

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
  /** Plan id (`trial`, `standard`, ...). Default `standard` (CLI) / `trial` (platform API). */
  plan?: string;
  /** Platform-created tenants: invite the first admin (UPDATE_PASSWORD + CONFIGURE_TOTP) and send "workspace ready". */
  inviteAdmin?: boolean;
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
  changed: { tenant: boolean; realm: boolean; idp: boolean; users: string[]; root: boolean; activated: boolean; kms: boolean; invited: boolean };
}

/**
 * Tenant provisioning (D-39, T7.02): an idempotent, resumable state machine.
 *
 *   provisioning --(all steps done)--> active        provisioning --(retries exhausted)--> failed --retry--> provisioning
 *
 * Steps (completed ones are recorded in `tenant.provision_steps`; every step is also idempotent by itself):
 *   rows    tenant + tenant_domain + tenant_quota (plan applied)
 *   realm   Keycloak realm `t-<slug>` from the template, client secret reference (+ optional brokered IdP, dev users)
 *   kms     the KMS key hook (`TENANT_KMS_PORT`; no-op until PIPE binds KES, T7.20)
 *   seed    in the tenant's context: root folder + ACL, system roles, default stamps
 *   invite  first admin: Keycloak user (set password + TOTP required actions), "workspace ready" email
 *   active  status -> active, `tenant.provisioned` in platform_audit_event
 *
 * Entry points: `provision(input)` (CLI, tests: rows + all steps, synchronously), `createPending(input)` (platform API:
 * rows only, a job runs the rest), `runJob(tenantId, attempt)` (the pg-boss handler).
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
    private readonly quotas: QuotaService,
    private readonly audit: PlatformAuditService,
    private readonly identity: TenantIdentityService,
    private readonly mailer: Mailer,
    @Optional() @Inject(TENANT_KMS_PORT) private readonly kms: TenantKmsPort = NOOP_TENANT_KMS,
  ) {}

  /**
   * Bring a realm provisioned from an older template up to date (re-running provisioning is the upgrade path).
   * Only the settings a template version introduced are applied, never the whole template: clients, secrets,
   * users and admin-console edits stay. v2: login localization (en/fr/ar) and the DMS login theme.
   */
  async upgradeRealm(realm: string): Promise<boolean> {
    const up = realmUpgradePatch(await loadRealmTemplate(), await this.keycloak.getRealm(realm));
    if (!up) return false;
    await this.keycloak.updateRealm(realm, up.patch);
    this.#log.log(`Realm ${realm}: template v${up.from} -> v${up.to}`);
    return true;
  }

  realmName(slug: string): string {
    return `t-${slug}`;
  }

  issuerFor(slug: string): string {
    return `${this.env.KEYCLOAK_PUBLIC_URL.replace(/\/$/, '')}/realms/${this.realmName(slug)}`;
  }

  /** Step `rows` only (platform API): the tenant exists as `provisioning`; a job completes it. */
  async createPending(input: ProvisionTenantInput): Promise<{ tenantId: string; slug: string; created: boolean }> {
    const { id, slug, created } = await this.ensureRows(input, true);
    return { tenantId: id, slug, created };
  }

  async provision(input: ProvisionTenantInput): Promise<ProvisionResult> {
    const { id } = await this.ensureRows(input);
    return this.execute(id, input);
  }

  /**
   * The `platform.provision` job: runs the remaining steps. Each failed attempt is recorded; on the last attempt the
   * tenant becomes `failed` (an operator can retry from the console) and the error is rethrown for pg-boss.
   */
  async runJob(tenantId: string, attempt: { retryCount: number; retryLimit: number }): Promise<void> {
    await this.platform.platformTx((trx) =>
      trx
        .updateTable('tenant')
        .set({ provision_attempts: sql<number>`provision_attempts + 1`, status: 'provisioning' })
        .where('id', '=', tenantId)
        .where('status', 'in', ['provisioning', 'failed'])
        .execute(),
    );
    try {
      await this.execute(tenantId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const final = attempt.retryCount >= attempt.retryLimit;
      await this.platform.platformTx(async (trx) => {
        await trx
          .updateTable('tenant')
          .set({ provision_error: message.slice(0, 1000), ...(final ? { status: 'failed' as const } : {}) })
          .where('id', '=', tenantId)
          .where('status', 'in', ['provisioning', 'failed'])
          .execute();
        if (final) await this.audit.record(trx, { actorType: 'system', actorId: null, action: 'tenant.provisioning_failed', tenantId, targetType: 'tenant', targetId: tenantId, details: { error: message.slice(0, 500) } });
      });
      this.directory.invalidate();
      throw e;
    }
  }

  /** Step 1: tenant, domain and quota rows (idempotent). */
  private async ensureRows(input: ProvisionTenantInput, rejectExisting = false): Promise<{ id: string; slug: string; created: boolean }> {
    const slug = input.slug.trim().toLowerCase();
    const bad = validateSlug(slug);
    if (bad) throw new AppError('VALIDATION_FAILED', `Invalid slug: ${bad}`, { errors: [{ path: 'slug', message: bad }] });
    if (!input.name.trim()) throw new AppError('VALIDATION_FAILED', 'Tenant name is required');
    const domain = `${slug}.${this.env.BASE_DOMAIN}`.toLowerCase();
    const planId = input.plan ?? 'standard';
    const plan = await this.quotas.plan(planId);
    let created = false;
    const id = await this.platform.platformTx(async (trx) => {
      let t = await trx.selectFrom('tenant').selectAll().where('slug', '=', slug).forUpdate().executeTakeFirst();
      if (!t) {
        t = await trx
          .insertInto('tenant')
          .values({
            id: newId(),
            slug,
            name: input.name.trim(),
            status: 'provisioning',
            plan: planId,
            settings: JSON.stringify({ adminEmail: input.adminEmail ?? null, inviteAdmin: input.inviteAdmin ?? false }),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        created = true;
      } else if (t.status === 'deleting' || t.status === 'deleted') {
        throw new AppError('CONFLICT', `Tenant ${slug} is ${t.status}`);
      } else if (rejectExisting) {
        throw new AppError('CONFLICT', `Tenant ${slug} already exists`);
      }
      const d = await trx
        .insertInto('tenant_domain')
        .values({ domain, tenant_id: t.id, kind: 'subdomain', verified_at: new Date() })
        .onConflict((oc) => oc.column('domain').doNothing())
        .returning('domain')
        .executeTakeFirst();
      if (d) created = true;
      const owner = await trx.selectFrom('tenant_domain').select('tenant_id').where('domain', '=', domain).executeTakeFirstOrThrow();
      if (owner.tenant_id !== t.id) throw new AppError('CONFLICT', `Domain ${domain} belongs to another tenant`);
      const hasQuota = await trx.selectFrom('tenant_quota').select('tenant_id').where('tenant_id', '=', t.id).executeTakeFirst();
      if (!hasQuota) await this.quotas.apply(trx, t.id, plan, {});
      return t.id;
    });
    return { id, slug, created };
  }

  /** Steps 2-6 for an existing tenant row. */
  async execute(tenantId: string, extra: Partial<ProvisionTenantInput> = {}): Promise<ProvisionResult> {
    const row = await this.platform.platformTx((trx) => trx.selectFrom('tenant').selectAll().where('id', '=', tenantId).executeTakeFirstOrThrow());
    const slug = row.slug;
    const settings = (row.settings ?? {}) as { adminEmail?: string | null; inviteAdmin?: boolean };
    const done = new Set(Object.keys((row.provision_steps ?? {}) as Record<string, unknown>));
    const mark = async (step: string): Promise<void> => {
      done.add(step);
      await this.platform.platformTx((trx) =>
        trx
          .updateTable('tenant')
          .set({ provision_steps: JSON.stringify(Object.fromEntries([...done].map((k) => [k, true]))), provision_error: null })
          .where('id', '=', tenantId)
          .execute(),
      );
    };
    const realm = this.realmName(slug);
    const issuer = this.issuerFor(slug);
    const domain = `${slug}.${this.env.BASE_DOMAIN}`.toLowerCase();
    const changed: ProvisionResult['changed'] = { tenant: row.status === 'provisioning' && done.size === 0, realm: false, idp: false, users: [], root: false, activated: false, kms: false, invited: false };
    const tenant = { id: row.id, name: row.name, oidc_issuer: row.oidc_issuer, oidc_client_id: row.oidc_client_id, oidc_client_secret_ref: row.oidc_client_secret_ref };

    // 2. Keycloak realm + client secret reference
    let clientSecret: string | null = null;
    if (await this.keycloak.realmExists(realm)) {
      clientSecret = await this.keycloak.clientSecret(realm, WEB_CLIENT_ID);
      if (!clientSecret) throw new AppError('CONFLICT', `Realm ${realm} exists without client ${WEB_CLIENT_ID}`);
      if (await this.upgradeRealm(realm)) changed.realm = true;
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
          ...(this.env.KEYCLOAK_SMTP_FROM && { smtpFrom: this.env.KEYCLOAK_SMTP_FROM }),
          ...smtpExtraOf(this.env),
          origins: tenantOrigins(this.env, slug),
        }),
      );
      changed.realm = true;
    }
    const currentSecret = tenant.oidc_client_secret_ref ? safeResolve(this.secrets, tenant.oidc_client_secret_ref) : null;
    if (tenant.oidc_issuer !== issuer || tenant.oidc_client_id !== WEB_CLIENT_ID || currentSecret !== clientSecret) {
      const ref = this.secrets.toRef(clientSecret);
      await this.platform.platformTx((trx) =>
        trx.updateTable('tenant').set({ oidc_issuer: issuer, oidc_client_id: WEB_CLIENT_ID, oidc_client_secret_ref: ref }).where('id', '=', tenant.id).execute(),
      );
      changed.tenant = true;
    }
    if (extra.idp) changed.idp = await this.ensureIdp(tenant.id, realm, extra.idp);
    for (const u of extra.localUsers ?? []) {
      if (await this.keycloak.ensureUser(realm, u)) changed.users.push(u.username);
    }
    await mark('realm');

    // 3. KMS key hook (no-op until the PIPE stream binds KES)
    if (!done.has('kms')) {
      const ref = await (this.kms ?? NOOP_TENANT_KMS).ensureKey({ id: tenant.id, slug });
      if (ref) {
        await this.platform.platformTx((trx) => trx.updateTable('tenant').set({ kms_key_ref: ref }).where('id', '=', tenant.id).execute());
        changed.kms = true;
      }
      await mark('kms');
    }

    // 4. seed in the tenant's context (RLS applies: dms_api role + app.tenant_id): root folder + ACL, system roles, stamps
    const { rootId, created } = await this.database.db.tx({ tenantId: tenant.id }, async (trx) => {
      const r = await FoldersService.seedRoot(trx, tenant.id, tenant.name);
      await sql`select app_seed_tenant_stamps()`.execute(trx);
      return r;
    });
    changed.root = created;
    await mark('seed');

    // 5. first admin (platform-created tenants): required actions UPDATE_PASSWORD + CONFIGURE_TOTP, "workspace ready" email
    const adminEmail = settings.adminEmail ?? extra.adminEmail ?? null;
    if ((settings.inviteAdmin || extra.inviteAdmin) && adminEmail && !done.has('invite')) {
      changed.invited = await this.inviteFirstAdmin({ id: tenant.id, slug, name: tenant.name, adminEmail, realm, issuer });
      await mark('invite');
    }

    // 6. activate + record tenant.provisioned
    await this.platform.platformTx(async (trx) => {
      const res = await trx
        .updateTable('tenant')
        .set({ status: 'active', provision_error: null })
        .where('id', '=', tenant.id)
        .where('status', 'in', ['provisioning', 'failed'])
        .executeTakeFirst();
      if (res.numUpdatedRows > 0n) {
        changed.activated = true;
        const event = createEvent(TenantProvisioned, {
          tenantId: tenant.id,
          actor: { type: 'system', id: extra.actor ?? null },
          aggregateId: tenant.id,
          payload: { tenantId: tenant.id, slug, name: tenant.name },
        });
        await this.audit.record(trx, {
          actorType: extra.actor === 'cli' ? 'cli' : 'system',
          actorId: extra.actor ?? null,
          action: 'tenant.provisioned',
          tenantId: tenant.id,
          targetType: 'tenant',
          targetId: tenant.id,
          details: { event, realm, domain },
        });
      }
    });
    await mark('active');
    this.directory.invalidate();
    this.#log.log(`tenant ${slug} provisioned (${JSON.stringify(changed)})`);
    return { tenantId: tenant.id, slug, realm, issuer, domain, rootFolderId: rootId, changed };
  }

  private async inviteFirstAdmin(t: { id: string; slug: string; name: string; adminEmail: string; realm: string; issuer: string }): Promise<boolean> {
    const id = { realm: t.realm, issuer: t.issuer, clientId: WEB_CLIENT_ID, externalIdp: null };
    try {
      await this.identity.createInvitedUser(id, {
        email: t.adminEmail,
        groups: [],
        lifespanSeconds: INVITATION_LIFESPAN_SECONDS,
        requiredActions: ['UPDATE_PASSWORD', 'CONFIGURE_TOTP'],
      });
    } catch (e) {
      if (!(e instanceof EmailTakenInIdpError)) throw e;
      return false; // already invited (a previous attempt, or a dev user with this email)
    }
    const origin = tenantOrigins(this.env, t.slug)[0] ?? `http://${t.slug}.${this.env.BASE_DOMAIN}`;
    const url = `${origin}/`;
    try {
      await this.mailer.send({
        to: t.adminEmail,
        subject: `Your ${t.name} workspace is ready`,
        text: `Your ${t.name} workspace is ready.\n\nOpen it here: ${url}\n\nYou will also receive a separate message from the workspace identity service with the link to set your password and enrol a two-factor authenticator (required for administrators).\n`,
        html: `<p>Your <strong>${escapeHtml(t.name)}</strong> workspace is ready.</p><p><a href="${url}">Open ${escapeHtml(t.name)}</a></p><p>You will also receive a separate message from the workspace identity service with the link to set your password and enrol a two-factor authenticator (required for administrators).</p>`,
      });
    } catch (e) {
      this.#log.warn(`workspace-ready email to ${t.adminEmail} failed: ${(e as Error).message}`);
    }
    return true;
  }

  private async ensureIdp(tenantId: string, realm: string, idp: BrokeredOidcIdp): Promise<boolean> {
    const alias = idp.alias ?? 'corporate-sso';
    const displayName = idp.displayName ?? 'Corporate SSO';
    let created = false;
    if (!(await this.keycloak.identityProviderExists(realm, alias))) {
      const d = await discoverOidc(this.env, idp.issuer);
      await this.keycloak.createIdentityProvider(realm, {
        alias,
        displayName,
        providerId: 'oidc',
        trustEmail: true,
        config: oidcKcConfig(d, { clientId: idp.clientId, clientSecret: idp.clientSecret }),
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

function escapeHtml(v: string): string {
  return v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function safeResolve(secrets: SecretRefs, ref: string): string | null {
  try {
    return secrets.resolve(ref);
  } catch {
    return null;
  }
}

/** Keycloak `smtpServer` fields for an authenticated / encrypted SMTP server (devMS); empty for the dev relay. */
export function smtpExtraOf(env: Pick<Env, 'KEYCLOAK_SMTP_USER' | 'KEYCLOAK_SMTP_PASSWORD' | 'KEYCLOAK_SMTP_SECURITY'>): { smtpExtra?: Record<string, string> } {
  const extra: Record<string, string> = {};
  if (env.KEYCLOAK_SMTP_USER) Object.assign(extra, { auth: 'true', user: env.KEYCLOAK_SMTP_USER, password: env.KEYCLOAK_SMTP_PASSWORD ?? '' });
  if (env.KEYCLOAK_SMTP_SECURITY === 'starttls') extra.starttls = 'true';
  if (env.KEYCLOAK_SMTP_SECURITY === 'ssl') extra.ssl = 'true';
  return Object.keys(extra).length ? { smtpExtra: extra } : {};
}
