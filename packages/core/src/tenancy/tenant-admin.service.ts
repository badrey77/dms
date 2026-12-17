import { Inject, Injectable, Logger } from '@nestjs/common';
import { rewriteUrl } from '@dms/auth';
import type { Env } from '@dms/config';
import {
  MAX_LOGO_BYTES,
  newId,
  type CreateIdp,
  type Idp,
  type IdpMapper,
  type IdpTestResult,
  type TenantSettings,
  type TenantUsage,
  type UpdateIdp,
} from '@dms/contracts';
import { sql } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { DatabaseService } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';
import { discoverOidc, oidcKcConfig } from './idp-config.js';
import { KeycloakAdmin, KeycloakAdminError, type KcIdentityProvider } from './keycloak-admin.js';
import { PlatformDbService } from './platform-db.js';
import { QuotaService } from './quota.service.js';
import { SecretRefs } from './secret-refs.js';
import { TenantDirectory } from './tenant-directory.service.js';

type Test = Pick<IdpTestResult, 'ok' | 'message'> & { details?: Record<string, unknown> };

/**
 * Tenant self-service (T7.03, D-35, D-39): workspace settings and branding, the upstream identity providers of the
 * tenant's Keycloak realm (OIDC and SAML, claim and group mappers, test connection) and usage against quota.
 * The caller checks `admin.tenant`; every change is audited in the tenant's audit log.
 */
@Injectable()
export class TenantAdminService {
  readonly #log = new Logger('TenantAdmin');

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly ctx: RequestContext,
    private readonly platform: PlatformDbService,
    private readonly database: DatabaseService,
    private readonly keycloak: KeycloakAdmin,
    private readonly secrets: SecretRefs,
    private readonly directory: TenantDirectory,
    private readonly quotas: QuotaService,
    private readonly audit: AuditService,
  ) {}

  private realm(): string {
    const t = this.ctx.requireTenant();
    const m = t.oidc ? /\/realms\/([^/]+)\/?$/.exec(t.oidc.issuer)?.[1] : undefined;
    return m ? decodeURIComponent(m) : `t-${t.slug}`;
  }

  private async tenantAudit(action: string, resourceId: string | null, details: Record<string, unknown>): Promise<void> {
    // audit_event.resource_id is a uuid: an identity provider is identified by its alias in the details.
    const isUuid = resourceId !== null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resourceId);
    await this.database.db.tx(this.ctx.tenantContext(), (trx) =>
      this.audit.record(trx, { action, resourceType: action.split('.')[0]!, resourceId: isUuid ? resourceId : null, details: isUuid || resourceId === null ? details : { alias: resourceId, ...details } }),
    );
  }

  // ---- settings and branding ----

  async settings(): Promise<TenantSettings> {
    const t = this.ctx.requireTenant();
    const r = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant').select(['name', 'plan', 'status', 'ocr_language', sql<boolean>`settings->'branding'->'logo' is not null`.as('has_logo'), sql<string | null>`settings->'branding'->'logo'->>'updatedAt'`.as('logo_at')]).where('id', '=', t.id).executeTakeFirstOrThrow(),
    );
    return {
      slug: t.slug,
      name: r.name,
      plan: r.plan,
      status: r.status,
      domain: `${t.slug}.${this.env.BASE_DOMAIN}`,
      ocrLanguage: r.ocr_language,
      branding: { hasLogo: r.has_logo, logoUrl: r.has_logo ? `/api/v1/tenant/logo?v=${encodeURIComponent(r.logo_at ?? '1')}` : null },
    };
  }

  async rename(name: string): Promise<TenantSettings> {
    const t = this.ctx.requireTenant();
    const before = t.name;
    await this.platform.platformTx((trx) => trx.updateTable('tenant').set({ name }).where('id', '=', t.id).execute());
    await this.keycloak.updateRealm(this.realm(), { displayName: name, displayNameHtml: name }).catch((e: Error) => this.#log.warn(`realm displayName update failed: ${e.message}`));
    this.directory.invalidate();
    await this.tenantAudit('tenant.updated', t.id, { from: { name: before }, to: { name } });
    return { ...(await this.settings()), name };
  }

  /** `PATCH /tenant` `ocrLanguage` (T8.02): the workspace default (null clears it). */
  async setOcrLanguage(ocrLanguage: string | null): Promise<TenantSettings> {
    const t = this.ctx.requireTenant();
    const before = (await this.settings()).ocrLanguage ?? null;
    if (before !== ocrLanguage) {
      await this.platform.platformTx((trx) => trx.updateTable('tenant').set({ ocr_language: ocrLanguage }).where('id', '=', t.id).execute());
      await this.tenantAudit('tenant.updated', t.id, { from: { ocrLanguage: before }, to: { ocrLanguage } });
    }
    return this.settings();
  }

  async setLogo(contentType: string, dataBase64: string): Promise<TenantSettings> {
    const t = this.ctx.requireTenant();
    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length || bytes.length > MAX_LOGO_BYTES) throw new AppError('VALIDATION_FAILED', `The logo must be between 1 byte and ${MAX_LOGO_BYTES / 1024} KiB`, { errors: [{ path: 'dataBase64', message: 'logo too large' }] });
    if (!matchesMagic(contentType, bytes)) throw new AppError('VALIDATION_FAILED', `The file is not a valid ${contentType}`, { errors: [{ path: 'contentType', message: 'content does not match the declared type' }] });
    const updatedAt = new Date().toISOString();
    const logo = JSON.stringify({ contentType, dataBase64: bytes.toString('base64'), updatedAt });
    await this.platform.platformTx((trx) =>
      trx.updateTable('tenant').set({ settings: sql`jsonb_set(settings, '{branding}', jsonb_build_object('logo', ${logo}::jsonb), true)` }).where('id', '=', t.id).execute(),
    );
    await this.syncRealmBranding(true, updatedAt);
    await this.tenantAudit('tenant.logo_changed', t.id, { contentType, bytes: bytes.length });
    return this.settings();
  }

  async removeLogo(): Promise<TenantSettings> {
    const t = this.ctx.requireTenant();
    await this.platform.platformTx((trx) => trx.updateTable('tenant').set({ settings: sql`settings #- '{branding,logo}'` }).where('id', '=', t.id).execute());
    await this.syncRealmBranding(false, '');
    await this.tenantAudit('tenant.logo_removed', t.id, {});
    return this.settings();
  }

  /** Realm attributes the Keycloak login theme reads (T7.43): `dms.tenantName`, `dms.logoUrl`. */
  private async syncRealmBranding(hasLogo: boolean, version: string): Promise<void> {
    const t = this.ctx.requireTenant();
    try {
      const realm = this.realm();
      const rep = await this.keycloak.getRealm(realm);
      const attributes: Record<string, string> = { ...((rep.attributes as Record<string, string> | undefined) ?? {}), 'dms.tenantName': t.name };
      const origin = (this.env.TENANT_ORIGINS[0] ?? `http://{slug}.${this.env.BASE_DOMAIN}`).replaceAll('{slug}', t.slug);
      if (hasLogo) attributes['dms.logoUrl'] = `${origin}/api/v1/tenant/logo?v=${encodeURIComponent(version)}`;
      else delete attributes['dms.logoUrl'];
      await this.keycloak.updateRealm(realm, { attributes });
    } catch (e) {
      this.#log.warn(`realm branding sync failed: ${(e as Error).message}`);
    }
  }

  /** The logo bytes (public: the login page of the workspace shows it). */
  async logo(): Promise<{ contentType: string; data: Buffer; updatedAt: string }> {
    const t = this.ctx.requireTenant();
    const r = await this.platform.platformTx((trx) =>
      trx.selectFrom('tenant').select(sql<unknown>`settings->'branding'->'logo'`.as('logo')).where('id', '=', t.id).executeTakeFirst(),
    );
    const logo = r?.logo as { contentType: string; dataBase64: string; updatedAt: string } | null | undefined;
    if (!logo) throw new AppError('NOT_FOUND', 'No logo');
    return { contentType: logo.contentType, data: Buffer.from(logo.dataBase64, 'base64'), updatedAt: logo.updatedAt };
  }

  usage(): Promise<TenantUsage> {
    return this.quotas.tenantUsage(this.ctx.requireTenant().id);
  }

  // ---- identity providers ----

  async listIdps(): Promise<Idp[]> {
    const t = this.ctx.requireTenant();
    const rows = await this.platform.platformTx((trx) => trx.selectFrom('tenant_idp').selectAll().where('tenant_id', '=', t.id).where('kind', 'in', ['oidc', 'saml']).orderBy('alias').execute());
    return rows.map(toIdp);
  }

  async getIdp(alias: string): Promise<Idp> {
    const t = this.ctx.requireTenant();
    const r = await this.platform.platformTx((trx) => trx.selectFrom('tenant_idp').selectAll().where('tenant_id', '=', t.id).where('alias', '=', alias).executeTakeFirst());
    if (!r) throw new AppError('NOT_FOUND', `Identity provider "${alias}" not found`);
    return toIdp(r);
  }

  async createIdp(input: CreateIdp): Promise<Idp> {
    const t = this.ctx.requireTenant();
    const realm = this.realm();
    const exists = await this.platform.platformTx((trx) => trx.selectFrom('tenant_idp').select('id').where('tenant_id', '=', t.id).where('alias', '=', input.alias).executeTakeFirst());
    if (exists || (await this.keycloak.identityProviderExists(realm, input.alias))) throw new AppError('CONFLICT', `An identity provider "${input.alias}" already exists`);
    const c = input.config;
    let rep: KcIdentityProvider;
    let publicConfig: Record<string, unknown>;
    let secretRef: string | null = null;
    if (c.kind === 'oidc') {
      const d = await discoverOidc(this.env, c.issuer);
      rep = { alias: input.alias, displayName: input.displayName, providerId: 'oidc', trustEmail: true, config: oidcKcConfig(d, { clientId: c.clientId, clientSecret: c.clientSecret, ...(c.scopes ? { scopes: c.scopes } : {}) }) };
      publicConfig = { issuer: c.issuer, clientId: c.clientId, ...(c.scopes ? { scopes: c.scopes } : {}) };
      secretRef = this.secrets.toRef(c.clientSecret);
    } else {
      rep = { alias: input.alias, displayName: input.displayName, providerId: 'saml', trustEmail: true, config: await this.samlConfig(realm, c) };
      publicConfig = { ...(c.metadataUrl ? { metadataUrl: c.metadataUrl } : {}), ...(c.singleSignOnUrl ? { singleSignOnUrl: c.singleSignOnUrl } : {}), ...(c.entityId ? { entityId: c.entityId } : {}) };
    }
    try {
      await this.keycloak.createIdentityProvider(realm, rep);
    } catch (e) {
      throw new AppError('IDP_UNREACHABLE', `Keycloak refused the provider: ${(e as Error).message.slice(0, 300)}`);
    }
    await this.platform.platformTx((trx) =>
      trx
        .insertInto('tenant_idp')
        .values({
          id: newId(),
          tenant_id: t.id,
          kind: c.kind,
          alias: input.alias,
          display_name: input.displayName,
          config: JSON.stringify({ ...publicConfig, managesUsers: input.managesUsers, mappers: [] }),
          secret_ref: secretRef,
          enabled: true,
          sync_status: 'synced',
        })
        .execute(),
    );
    await this.tenantAudit('idp.created', input.alias, { kind: c.kind, displayName: input.displayName, managesUsers: input.managesUsers, ...publicConfig });
    return this.getIdp(input.alias);
  }

  async updateIdp(alias: string, patch: UpdateIdp): Promise<Idp> {
    const t = this.ctx.requireTenant();
    const realm = this.realm();
    const cur = await this.platform.platformTx((trx) => trx.selectFrom('tenant_idp').selectAll().where('tenant_id', '=', t.id).where('alias', '=', alias).executeTakeFirst());
    if (!cur) throw new AppError('NOT_FOUND', `Identity provider "${alias}" not found`);
    const kc = await this.keycloak.getIdentityProvider(realm, alias);
    if (!kc) throw new AppError('CONFLICT', `Identity provider "${alias}" is missing in the realm`);
    const config = { ...((cur.config ?? {}) as Record<string, unknown>) };
    let secretRef = cur.secret_ref;
    const rep: Record<string, unknown> = { ...kc, ...(patch.displayName ? { displayName: patch.displayName } : {}), ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}) };
    if (patch.config) {
      if (patch.config.kind !== cur.kind) throw new AppError('VALIDATION_FAILED', 'The kind of a provider cannot change', { errors: [{ path: 'config.kind', message: 'immutable' }] });
      if (patch.config.kind === 'oidc') {
        const c = patch.config;
        const issuer = c.issuer ?? (config.issuer as string);
        const clientId = c.clientId ?? (config.clientId as string);
        const clientSecret = c.clientSecret ?? (cur.secret_ref ? this.secrets.resolve(cur.secret_ref) : '');
        const d = await discoverOidc(this.env, issuer);
        rep.config = oidcKcConfig(d, { clientId, clientSecret, ...(c.scopes ? { scopes: c.scopes } : {}) });
        Object.assign(config, { issuer, clientId, ...(c.scopes ? { scopes: c.scopes } : {}) });
        if (c.clientSecret) secretRef = this.secrets.toRef(c.clientSecret);
      } else {
        rep.config = { ...kc.config, ...(await this.samlConfig(realm, patch.config)) };
        Object.assign(config, { ...(patch.config.metadataUrl ? { metadataUrl: patch.config.metadataUrl } : {}), ...(patch.config.singleSignOnUrl ? { singleSignOnUrl: patch.config.singleSignOnUrl } : {}) });
      }
    }
    if (patch.managesUsers !== undefined) config.managesUsers = patch.managesUsers;
    try {
      await this.keycloak.updateIdentityProvider(realm, alias, rep);
    } catch (e) {
      throw new AppError('IDP_UNREACHABLE', `Keycloak refused the update: ${(e as Error).message.slice(0, 300)}`);
    }
    await this.platform.platformTx((trx) =>
      trx
        .updateTable('tenant_idp')
        .set({ ...(patch.displayName ? { display_name: patch.displayName } : {}), ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}), config: JSON.stringify(config), secret_ref: secretRef, sync_status: 'synced' })
        .where('id', '=', cur.id)
        .execute(),
    );
    await this.tenantAudit('idp.updated', alias, { displayName: patch.displayName, enabled: patch.enabled, managesUsers: patch.managesUsers, configChanged: Boolean(patch.config) });
    return this.getIdp(alias);
  }

  async deleteIdp(alias: string): Promise<void> {
    const t = this.ctx.requireTenant();
    await this.getIdp(alias);
    await this.keycloak.deleteIdentityProvider(this.realm(), alias);
    await this.platform.platformTx((trx) => trx.deleteFrom('tenant_idp').where('tenant_id', '=', t.id).where('alias', '=', alias).execute());
    await this.tenantAudit('idp.deleted', alias, {});
  }

  /** Replace the claim and group mappers of a provider (Keycloak identity-provider mappers). */
  async setMappers(alias: string, mappers: IdpMapper[]): Promise<Idp> {
    const t = this.ctx.requireTenant();
    const realm = this.realm();
    const idp = await this.getIdp(alias);
    for (const m of mappers) {
      if (m.kind === 'attribute' && !m.userAttribute) throw new AppError('VALIDATION_FAILED', 'userAttribute is required for an attribute mapper', { errors: [{ path: 'mappers', message: `${m.name}: userAttribute required` }] });
      if (m.kind === 'group' && !m.group) throw new AppError('VALIDATION_FAILED', 'group is required for a group mapper', { errors: [{ path: 'mappers', message: `${m.name}: group required` }] });
    }
    const prefix = idp.kind === 'saml' ? 'saml' : 'oidc';
    for (const existing of await this.keycloak.listIdpMappers(realm, alias)) await this.keycloak.deleteIdpMapper(realm, alias, existing.id);
    for (const m of mappers) {
      if (m.kind === 'attribute') {
        await this.keycloak.createIdpMapper(realm, alias, {
          name: m.name,
          identityProviderAlias: alias,
          identityProviderMapper: `${prefix}-user-attribute-idp-mapper`,
          config: idp.kind === 'saml' ? { 'attribute.name': m.claim, 'user.attribute': m.userAttribute!, syncMode: 'FORCE' } : { claim: m.claim, 'user.attribute': m.userAttribute!, syncMode: 'FORCE' },
        });
      } else {
        await this.keycloak.ensureGroup(realm, m.group!.replace(/^\/+/, ''));
        const pair = [{ key: m.claim, value: m.value ?? '.*' }];
        await this.keycloak.createIdpMapper(realm, alias, {
          name: m.name,
          identityProviderAlias: alias,
          identityProviderMapper: `${prefix}-advanced-group-idp-mapper`,
          config: { [idp.kind === 'saml' ? 'attributes' : 'claims']: JSON.stringify(pair), group: `/${m.group!.replace(/^\/+/, '')}`, syncMode: 'FORCE' },
        });
      }
    }
    const row = await this.platform.platformTx((trx) => trx.selectFrom('tenant_idp').select(['id', 'config']).where('tenant_id', '=', t.id).where('alias', '=', alias).executeTakeFirstOrThrow());
    await this.platform.platformTx((trx) =>
      trx.updateTable('tenant_idp').set({ config: JSON.stringify({ ...((row.config ?? {}) as object), mappers }) }).where('id', '=', row.id).execute(),
    );
    await this.tenantAudit('idp.mappers_changed', alias, { mappers: mappers.map((m) => ({ name: m.name, kind: m.kind, claim: m.claim })) });
    return this.getIdp(alias);
  }

  // ---- test connection ----

  /** Test a saved provider, optionally with a changed configuration (not stored). */
  async testSaved(alias: string): Promise<IdpTestResult> {
    const idp = await this.getIdp(alias);
    if (idp.kind === 'oidc') return this.testOidc(String(idp.config.issuer ?? ''));
    return this.testSaml({ metadataUrl: idp.config.metadataUrl as string | undefined, singleSignOnUrl: idp.config.singleSignOnUrl as string | undefined });
  }

  async testConfig(config: { kind: 'oidc'; issuer?: string } | { kind: 'saml'; metadataUrl?: string; singleSignOnUrl?: string }): Promise<IdpTestResult> {
    if (config.kind === 'oidc') return this.testOidc(config.issuer ?? '');
    return this.testSaml(config);
  }

  private async testOidc(issuer: string): Promise<Test> {
    if (!issuer) return { ok: false, message: 'No issuer configured' };
    try {
      const d = await discoverOidc(this.env, issuer);
      const jwksUrl = d.jwksUrl ? rewriteUrl(d.jwksUrl, { from: this.env.KEYCLOAK_SELF_URL, to: this.env.KEYCLOAK_INTERNAL_URL }) : '';
      const jwks = jwksUrl ? await fetch(jwksUrl, { signal: AbortSignal.timeout(8_000) }).catch(() => null) : null;
      if (d.jwksUrl && !jwks?.ok) return { ok: false, message: `Discovery works but the signing keys (${d.jwksUrl}) cannot be fetched (${jwks?.status ?? 'unreachable'})`, details: { issuer: d.issuer } };
      if (d.issuer.replace(/\/$/, '') !== issuer.replace(/\/$/, '')) return { ok: false, message: `The provider announces the issuer ${d.issuer}, not ${issuer}`, details: { issuer: d.issuer } };
      return { ok: true, message: 'Discovery document and signing keys fetched', details: { issuer: d.issuer, authorizationEndpoint: d.authorizationUrl, jwksUri: d.jwksUrl } };
    } catch (e) {
      return { ok: false, message: e instanceof AppError ? (e.detail ?? e.message) : (e as Error).message };
    }
  }

  private async testSaml(c: { metadataUrl?: string | undefined; singleSignOnUrl?: string | undefined }): Promise<Test> {
    if (c.metadataUrl) {
      try {
        const res = await fetch(rewriteUrl(c.metadataUrl, { from: this.env.KEYCLOAK_PUBLIC_URL, to: this.env.KEYCLOAK_INTERNAL_URL }), { signal: AbortSignal.timeout(8_000) });
        if (!res.ok) return { ok: false, message: `Metadata URL answered ${res.status}` };
        const xml = await res.text();
        if (!/EntityDescriptor/.test(xml)) return { ok: false, message: 'The URL does not return SAML metadata (no EntityDescriptor)' };
        const sso = /SingleSignOnService[^>]*Location="([^"]+)"/.exec(xml)?.[1];
        return { ok: Boolean(sso), message: sso ? 'SAML metadata fetched' : 'SAML metadata has no SingleSignOnService', details: { singleSignOnUrl: sso ?? null } };
      } catch (e) {
        return { ok: false, message: `Cannot fetch the metadata: ${(e as Error).message}` };
      }
    }
    if (c.singleSignOnUrl) {
      try {
        const res = await fetch(c.singleSignOnUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8_000) });
        return { ok: res.status < 500, message: `SSO URL answered ${res.status}` };
      } catch (e) {
        return { ok: false, message: `Cannot reach the SSO URL: ${(e as Error).message}` };
      }
    }
    return { ok: false, message: 'Give a metadata URL or an SSO URL' };
  }

  private async samlConfig(realm: string, c: { metadataUrl?: string | undefined; singleSignOnUrl?: string | undefined; entityId?: string | undefined; signingCertificate?: string | undefined }): Promise<Record<string, string>> {
    let cfg: Record<string, string> = {};
    if (c.metadataUrl) {
      try {
        cfg = await this.keycloak.importIdpConfig(realm, 'saml', c.metadataUrl);
      } catch (e) {
        throw new AppError('IDP_UNREACHABLE', `Keycloak could not read the SAML metadata: ${(e instanceof KeycloakAdminError ? e.message : String(e)).slice(0, 300)}`);
      }
    }
    if (c.singleSignOnUrl) cfg.singleSignOnServiceUrl = c.singleSignOnUrl;
    if (c.entityId) cfg.idpEntityId = c.entityId;
    if (c.signingCertificate) cfg.signingCertificate = c.signingCertificate.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, '');
    if (!cfg.singleSignOnServiceUrl) throw new AppError('VALIDATION_FAILED', 'A SAML provider needs a metadata URL or an SSO URL', { errors: [{ path: 'config', message: 'metadataUrl or singleSignOnUrl required' }] });
    return { postBindingResponse: 'true', postBindingAuthnRequest: 'true', wantAuthnRequestsSigned: 'false', validateSignature: cfg.signingCertificate ? 'true' : 'false', syncMode: 'FORCE', ...cfg };
  }
}

function toIdp(r: { alias: string; kind: string; display_name: string; enabled: boolean; sync_status: string; config: unknown }): Idp {
  const { mappers, managesUsers, ...config } = (r.config ?? {}) as Record<string, unknown> & { mappers?: IdpMapper[]; managesUsers?: boolean };
  return {
    alias: r.alias,
    kind: r.kind as Idp['kind'],
    displayName: r.display_name,
    enabled: r.enabled,
    managesUsers: managesUsers ?? true,
    syncStatus: r.sync_status as Idp['syncStatus'],
    config,
    mappers: mappers ?? [],
  };
}

function matchesMagic(contentType: string, b: Buffer): boolean {
  switch (contentType) {
    case 'image/png':
      return b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg':
      return b[0] === 0xff && b[1] === 0xd8;
    case 'image/webp':
      return b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP';
    case 'image/svg+xml': {
      const s = b.toString('utf8');
      return /<svg[\s>]/i.test(s) && !/<script|\son\w+\s*=|javascript:|<foreignObject/i.test(s);
    }
    default:
      return false;
  }
}
