import { rewriteUrl } from '@dms/auth';
import type { Env } from '@dms/config';
import { AppError } from '../platform/errors.js';

export interface OidcDiscovery {
  issuer: string;
  authorizationUrl: string;
  tokenUrl: string;
  jwksUrl: string;
  userInfoUrl: string;
  logoutUrl: string;
}

/**
 * Fetch an upstream OIDC provider's discovery document and translate its endpoints for Keycloak.
 * Keycloak calls token/JWKS server-side: when the IdP is our own Keycloak (simulated corporate IdP, dev), those
 * calls must target Keycloak itself (KEYCLOAK_SELF_URL), while the browser endpoints keep the public URL.
 */
export async function discoverOidc(env: Env, issuer: string): Promise<OidcDiscovery> {
  const url = rewriteUrl(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, { from: env.KEYCLOAK_PUBLIC_URL, to: env.KEYCLOAK_INTERNAL_URL });
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
  } catch (e) {
    throw new AppError('IDP_UNREACHABLE', `Cannot reach ${issuer}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new AppError('IDP_UNREACHABLE', `Discovery of ${issuer} answered ${res.status}`);
  const meta = (await res.json().catch(() => null)) as Record<string, string> | null;
  if (!meta?.authorization_endpoint || !meta.token_endpoint) throw new AppError('IDP_UNREACHABLE', `${issuer} is not an OpenID Connect provider (no authorization/token endpoint)`);
  const backchannel = (u: string | undefined) =>
    u ? rewriteUrl(rewriteUrl(u, { from: env.KEYCLOAK_INTERNAL_URL, to: env.KEYCLOAK_PUBLIC_URL }), { from: env.KEYCLOAK_PUBLIC_URL, to: env.KEYCLOAK_SELF_URL }) : '';
  const browser = (u: string | undefined) => (u ? rewriteUrl(u, { from: env.KEYCLOAK_INTERNAL_URL, to: env.KEYCLOAK_PUBLIC_URL }) : '');
  return {
    issuer: meta.issuer ?? issuer,
    authorizationUrl: browser(meta.authorization_endpoint),
    tokenUrl: backchannel(meta.token_endpoint),
    jwksUrl: backchannel(meta.jwks_uri),
    userInfoUrl: backchannel(meta.userinfo_endpoint),
    logoutUrl: browser(meta.end_session_endpoint),
  };
}

/** Keycloak `config` map of an OIDC identity provider. */
export function oidcKcConfig(d: OidcDiscovery, o: { clientId: string; clientSecret: string; scopes?: string }): Record<string, string> {
  return {
    issuer: d.issuer,
    authorizationUrl: d.authorizationUrl,
    tokenUrl: d.tokenUrl,
    jwksUrl: d.jwksUrl,
    userInfoUrl: d.userInfoUrl,
    logoutUrl: d.logoutUrl,
    clientId: o.clientId,
    clientSecret: o.clientSecret,
    clientAuthMethod: 'client_secret_post',
    defaultScope: o.scopes ?? 'openid profile email',
    validateSignature: 'true',
    useJwksUrl: 'true',
    pkceEnabled: 'true',
    pkceMethod: 'S256',
    syncMode: 'FORCE',
  };
}
