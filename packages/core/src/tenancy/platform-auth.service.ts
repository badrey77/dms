import { Inject, Injectable } from '@nestjs/common';
import { BearerTokenError, BearerVerifier } from '@dms/auth';
import type { Env } from '@dms/config';
import type { PlatformOperator } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { ENV } from '../platform/tokens.js';

export const PLATFORM_OPERATOR_ROLE = 'platform-operator';
/** Clients of the `platform` realm that may call the platform API (console SPA and the dev CLI/probe client). */
export const PLATFORM_CLIENT_IDS = ['dms-console', 'dms-platform-cli'];

/**
 * Authentication of `/platform/v1` (T7.01, D-35): bearer tokens of the `platform` realm only. Tenant tokens fail
 * the issuer check (401); platform tokens fail the same check on tenant hosts, which never serve this API.
 */
@Injectable()
export class PlatformAuthService {
  readonly #bearer: BearerVerifier;
  readonly issuer: string;

  constructor(@Inject(ENV) env: Env) {
    this.issuer = `${env.KEYCLOAK_PUBLIC_URL.replace(/\/$/, '')}/realms/${env.PLATFORM_REALM}`;
    this.#bearer = new BearerVerifier({ rewrite: { from: env.KEYCLOAK_PUBLIC_URL, to: env.KEYCLOAK_INTERNAL_URL } });
  }

  /** Verify an `Authorization` header. 401 without a valid platform token; 403 without the operator role. */
  async authenticate(authorization: string | undefined): Promise<PlatformOperator> {
    if (!authorization?.startsWith('Bearer ')) throw new AppError('UNAUTHENTICATED');
    return this.operatorOf(authorization.slice(7).trim());
  }

  async operatorOf(token: string): Promise<PlatformOperator> {
    let claims: Record<string, unknown>;
    try {
      claims = (await this.#bearer.verify(token, { issuer: this.issuer, audience: PLATFORM_CLIENT_IDS })) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof BearerTokenError) throw new AppError('UNAUTHENTICATED');
      throw e;
    }
    const roles = [...new Set([...rolesOf(claims.roles), ...rolesOf((claims.realm_access as { roles?: unknown } | undefined)?.roles)])];
    if (!roles.includes(PLATFORM_OPERATOR_ROLE)) throw new AppError('PLATFORM_FORBIDDEN');
    const subject = typeof claims.sub === 'string' ? claims.sub : '';
    if (!subject) throw new AppError('UNAUTHENTICATED');
    const str = (k: string): string | null => (typeof claims[k] === 'string' && claims[k] ? (claims[k] as string) : null);
    return {
      subject,
      name: str('name') ?? str('preferred_username') ?? str('email') ?? subject,
      email: str('email'),
      roles,
    };
  }

  /**
   * A platform-realm token presented on a tenant host (support access, T7.07): verified, without requiring
   * the operator role to be re-checked by the caller beyond this method. Returns null when it is not one.
   */
  async tryOperator(token: string): Promise<PlatformOperator | null> {
    try {
      return await this.operatorOf(token);
    } catch {
      return null;
    }
  }
}

function rolesOf(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string') : [];
}
