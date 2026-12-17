import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  BearerTokenError,
  BearerVerifier,
  OidcClients,
  Sealer,
  claimsToIdentity,
  safeEqual,
  type LoginState,
  type Principal,
  type TenantOidcSettings,
} from '@dms/auth';
import type { Env } from '@dms/config';
import type { Session } from '@dms/contracts';
import {
  AppError,
  DatabaseService,
  ENV,
  GroupSyncService,
  PlatformAuthService,
  PrincipalDirectory,
  SupportAccessService,
  RequestContext,
  SecretRefs,
  SessionsService,
  UsersService,
  type ResolvedTenant,
  type SessionRecord,
  type UserRecord,
} from '@dms/core';
import { AuthCookies, safeReturnTo } from './cookies.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function unverifiedIssuer(token: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { iss?: unknown };
    return typeof claims.iss === 'string' ? claims.iss : undefined;
  } catch {
    return undefined;
  }
}

/** Origin the browser used (Host incl. port; behind nginx via X-Forwarded-*). */
export function requestOrigin(req: Request): string {
  const trust = Boolean(req.app.get('trust proxy'));
  const host = (trust && typeof req.headers['x-forwarded-host'] === 'string' ? req.headers['x-forwarded-host'].split(',')[0]?.trim() : undefined) ?? req.headers.host ?? 'localhost';
  return `${req.protocol}://${host}`;
}

interface ResolvedSession {
  principal: Principal;
  session: SessionRecord;
  user: UserRecord;
}

/**
 * Per-tenant BFF (T0.08, D-08 + D-35): the Host tenant's realm issuer and `dms-web` client; PKCE, state and
 * nonce; server-side sessions; bearer tokens validated against the Host tenant's issuer only.
 */
@Injectable()
export class AuthService {
  readonly #log = new Logger('Auth');
  readonly cookies: AuthCookies;
  readonly #loginSealer: Sealer;
  readonly #oidc: OidcClients;
  readonly #bearer: BearerVerifier;
  readonly #bearerUsers = new Map<string, { until: number; user: UserRecord }>();

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly ctx: RequestContext,
    private readonly database: DatabaseService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    private readonly secrets: SecretRefs,
    private readonly groupSync: GroupSyncService,
    private readonly directory: PrincipalDirectory,
    private readonly platformAuth: PlatformAuthService,
    private readonly support: SupportAccessService,
  ) {
    this.cookies = new AuthCookies(env.COOKIE_SECURE);
    this.#loginSealer = new Sealer(env.SECRETS_KEY, 'login-state');
    const rewrite = { from: env.KEYCLOAK_PUBLIC_URL, to: env.KEYCLOAK_INTERNAL_URL };
    this.#oidc = new OidcClients({ rewrite, allowInsecure: env.NODE_ENV !== 'production' });
    this.#bearer = new BearerVerifier({ rewrite });
  }

  oidcSettings(t: ResolvedTenant): TenantOidcSettings {
    if (!t.oidc) throw new AppError('SERVICE_UNAVAILABLE', 'This workspace has no identity provider configured');
    return { issuer: t.oidc.issuer, clientId: t.oidc.clientId, clientSecret: this.secrets.resolve(t.oidc.clientSecretRef) };
  }

  // ---- BFF login flow ----

  async startLogin(req: Request, res: Response, returnTo: unknown): Promise<void> {
    const tenant = this.ctx.requireTenant();
    const settings = this.oidcSettings(tenant);
    const redirectUri = `${requestOrigin(req)}/auth/callback`;
    const { url, state } = await this.#oidc.startLogin(settings, redirectUri, safeReturnTo(returnTo));
    res.cookie(this.cookies.login, this.#loginSealer.seal(JSON.stringify(state)), this.cookies.loginOptions());
    res.redirect(302, url.href);
  }

  async finishLogin(req: Request, res: Response): Promise<void> {
    const tenant = this.ctx.requireTenant();
    const raw = this.#loginSealer.open(req.cookies?.[this.cookies.login] as string | undefined);
    res.clearCookie(this.cookies.login, this.cookies.clearOptions());
    const state = raw ? (JSON.parse(raw) as LoginState) : null;
    if (!state || Date.now() - state.createdAt > 10 * 60_000) throw new AppError('UNAUTHENTICATED', 'Login expired or not started here; try again');
    if (typeof req.query.error === 'string') throw new AppError('UNAUTHENTICATED', `Identity provider: ${req.query.error}`);
    const settings = this.oidcSettings(tenant);
    if (state.issuer !== settings.issuer) throw new AppError('UNAUTHENTICATED', 'Login was started for another workspace');
    const callbackUrl = new URL(req.originalUrl, state.redirectUri);
    let result;
    try {
      result = await this.#oidc.finishLogin(settings, callbackUrl, state);
    } catch (e) {
      this.#log.warn(`OIDC callback failed for ${tenant.slug}: ${(e as Error).message}`);
      throw new AppError('UNAUTHENTICATED', 'Sign-in could not be completed');
    }
    if (result.identity.issuer !== settings.issuer) throw new AppError('UNAUTHENTICATED', 'Token issuer mismatch');
    const { token, session } = await this.database.db.tx({ tenantId: tenant.id }, async (trx) => {
      const user = await this.users.upsertFromIdentity(trx, tenant.id, result.identity);
      if (user.status !== 'active') throw new AppError('ACCOUNT_DISABLED', 'This account is deactivated; contact your administrator');
      if (result.tokens.groups) await this.groupSync.syncFromClaims(trx, tenant.id, user.id, result.tokens.groups);
      await this.groupSync.ensureBootstrapAdmin(trx, tenant.id, user, tenant.adminEmail);
      return this.sessions.create(trx, { tenantId: tenant.id, userId: user.id, tokens: result.tokens, userAgent: req.headers['user-agent'] });
    });
    const maxAge = session.absoluteExpiresAt.getTime() - Date.now();
    res.cookie(this.cookies.session, token, this.cookies.sessionOptions(maxAge));
    res.cookie(this.cookies.csrf, session.csrfToken, this.cookies.csrfOptions(maxAge));
    res.redirect(302, safeReturnTo(state.returnTo));
  }

  async logout(req: Request, res: Response): Promise<{ redirectUrl: string | null }> {
    const tenant = this.ctx.requireTenant();
    const token = req.cookies?.[this.cookies.session] as string | undefined;
    let idToken: string | null = null;
    if (token) {
      const header = req.headers['x-csrf-token'];
      const cookie = req.cookies?.[this.cookies.csrf] as string | undefined;
      await this.database.db.tx({ tenantId: tenant.id }, async (trx) => {
        const s = await this.sessions.findByToken(trx, token);
        if (!s) return;
        if (typeof header !== 'string' || !cookie || !safeEqual(header, cookie) || !safeEqual(header, s.csrfToken)) {
          throw new AppError('CSRF_TOKEN_INVALID');
        }
        idToken = s.idToken;
        await this.sessions.delete(trx, s.id);
      });
    }
    res.clearCookie(this.cookies.session, this.cookies.clearOptions());
    res.clearCookie(this.cookies.csrf, { ...this.cookies.clearOptions(), httpOnly: false });
    let redirectUrl: string | null = null;
    try {
      redirectUrl = await this.#oidc.endSessionUrl(this.oidcSettings(tenant), `${requestOrigin(req)}/`, idToken ?? undefined);
    } catch (e) {
      this.#log.warn(`end_session_endpoint unavailable: ${(e as Error).message}`);
    }
    return { redirectUrl };
  }

  // ---- principal resolution (cookie or bearer, D-08) ----

  /** Principal for this request, or null. Throws only on infrastructure errors. */
  async resolvePrincipal(req: Request): Promise<Principal | null> {
    const tenant = this.ctx.tenant;
    if (!tenant) return null;
    const authz = req.headers.authorization;
    if (authz?.startsWith('Bearer ')) {
      const token = authz.slice(7).trim();
      // A platform-realm token on a tenant host is only valid inside an approved support-access window (T7.07).
      if (unverifiedIssuer(token) === this.platformAuth.issuer) return this.supportPrincipal(tenant, token, req);
      return this.bearerPrincipal(tenant, token);
    }
    return (await this.sessionPrincipal(req, tenant))?.principal ?? null;
  }

  async session(req: Request): Promise<Session | null> {
    const tenant = this.ctx.requireTenant();
    const r = await this.sessionPrincipal(req, tenant);
    if (!r) return null;
    return {
      authenticated: true,
      user: { id: r.user.id, displayName: r.user.displayName, email: r.user.email },
      tenant: { slug: tenant.slug, name: tenant.name },
      expiresAt: this.sessions.expiresAt(r.session).toISOString(),
    };
  }

  /** CSRF for cookie-authenticated mutations: X-CSRF-Token must equal the session's token. */
  async checkCsrf(req: Request): Promise<boolean> {
    const header = req.headers['x-csrf-token'];
    const tenant = this.ctx.requireTenant();
    const r = await this.sessionPrincipal(req, tenant);
    return !!r && typeof header === 'string' && safeEqual(header, r.session.csrfToken);
  }

  private async sessionPrincipal(req: Request, tenant: ResolvedTenant): Promise<ResolvedSession | null> {
    const cached = (req as Request & { dmsSession?: ResolvedSession | null }).dmsSession;
    if (cached !== undefined) return cached;
    const token = req.cookies?.[this.cookies.session] as string | undefined;
    let out: ResolvedSession | { disabled: true } | null = null;
    if (token) {
      out = await this.database.db.tx({ tenantId: tenant.id }, async (trx) => {
        let s = await this.sessions.findByToken(trx, token);
        if (!s || s.tenantId !== tenant.id) return null;
        const user = await this.users.findById(trx, s.userId);
        if (!user) {
          await this.sessions.delete(trx, s.id);
          return null;
        }
        // T2.05: a deactivated user keeps the session (reactivation restores access) but every call is 403.
        if (user.status !== 'active') return { disabled: true as const };
        if (s.accessExpiresAt && s.accessExpiresAt.getTime() <= Date.now() + 10_000) {
          if (!s.refreshToken) {
            await this.sessions.delete(trx, s.id);
            return null;
          }
          try {
            const tokens = await this.#oidc.refresh(this.oidcSettings(tenant), s.refreshToken);
            s = await this.sessions.updateTokens(trx, s, tokens);
            if (tokens.groups) await this.groupSync.syncFromClaims(trx, tenant.id, user.id, tokens.groups);
          } catch (e) {
            this.#log.log(`session refresh failed (${(e as Error).message}); signing out`);
            await this.sessions.delete(trx, s.id);
            return null;
          }
        }
        s = await this.sessions.touch(trx, s);
        const attrs = await this.directory.load(trx, tenant.id, user.id);
        return {
          session: s,
          user,
          principal: {
            tenantId: tenant.id,
            userId: user.id,
            displayName: user.displayName,
            email: user.email,
            via: 'session' as const,
            sessionId: s.id,
            groupIds: attrs?.groupIds ?? [],
            roleIds: attrs?.roleIds ?? [],
            permissions: [...(attrs?.permissions ?? [])],
          },
        };
      });
    }
    if (out && 'disabled' in out) {
      (req as Request & { dmsSession?: ResolvedSession | null }).dmsSession = null;
      throw new AppError('ACCOUNT_DISABLED', 'This account is deactivated; contact your administrator');
    }
    (req as Request & { dmsSession?: ResolvedSession | null }).dmsSession = out;
    return out;
  }

  /** Read-only principal of a platform operator during an approved support-access grant; null (401) otherwise. */
  private async supportPrincipal(tenant: ResolvedTenant, token: string, req: Request): Promise<Principal | null> {
    const operator = await this.platformAuth.tryOperator(token);
    if (!operator) return null;
    const session = await this.support.session(tenant.id, operator, this.platformAuth.issuer);
    if (!session) return null;
    if (!SAFE_METHODS.has(req.method)) throw new AppError('SUPPORT_ACCESS_READ_ONLY', 'Support access is read-only');
    return { tenantId: tenant.id, userId: session.userId, displayName: session.displayName, email: operator.email, via: 'bearer', groupIds: [], roleIds: [], permissions: [] };
  }

  private async bearerPrincipal(tenant: ResolvedTenant, token: string): Promise<Principal | null> {
    if (!tenant.oidc) return null;
    let claims;
    try {
      claims = await this.#bearer.verify(token, { issuer: tenant.oidc.issuer, audience: tenant.oidc.clientId });
    } catch (e) {
      if (e instanceof BearerTokenError) return null;
      throw e;
    }
    const identity = claimsToIdentity(claims as Record<string, unknown>);
    const key = `${tenant.id}|${identity.subject}`;
    let user = this.#bearerUsers.get(key);
    const claimGroups = Array.isArray((claims as Record<string, unknown>).groups)
      ? ((claims as Record<string, unknown>).groups as unknown[]).filter((g): g is string => typeof g === 'string')
      : null;
    if (!user || user.until < Date.now()) {
      const u = await this.database.db.tx({ tenantId: tenant.id }, async (trx) => {
        const rec = await this.users.upsertFromIdentity(trx, tenant.id, identity);
        if (rec.status === 'active') {
          if (claimGroups) await this.groupSync.syncFromClaims(trx, tenant.id, rec.id, claimGroups);
          await this.groupSync.ensureBootstrapAdmin(trx, tenant.id, rec, tenant.adminEmail);
        }
        return rec;
      });
      user = { until: Date.now() + 60_000, user: u };
      this.#bearerUsers.set(key, user);
      if (this.#bearerUsers.size > 10_000) this.#bearerUsers.clear();
    }
    const userId = user.user.id;
    const attrs = await this.database.db.tx({ tenantId: tenant.id }, (trx) => this.directory.load(trx, tenant.id, userId));
    if (!attrs) return null;
    if (attrs.status !== 'active') throw new AppError('ACCOUNT_DISABLED', 'This account is deactivated; contact your administrator');
    return {
      tenantId: tenant.id,
      userId: user.user.id,
      displayName: user.user.displayName,
      email: user.user.email,
      via: 'bearer',
      groupIds: attrs.groupIds,
      roleIds: attrs.roleIds,
      permissions: [...attrs.permissions],
    };
  }
}
