import * as client from 'openid-client';
import { rewritingFetch, type UrlRewrite } from './url-rewrite.js';
import { claimsToIdentity, type OidcIdentity } from './claims.js';

/** The OIDC client of one tenant: its realm issuer and the confidential `dms-web` client (D-35). */
export interface TenantOidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string;
}

/** Per-login secrets, kept in a sealed host-only cookie between /auth/login and /auth/callback. */
export interface LoginState {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  returnTo: string;
  issuer: string;
  createdAt: number;
}

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** Epoch ms. */
  accessExpiresAt?: number;
  /** `groups` claim of the (refreshed) ID token, when present (T2.02 group sync on refresh). */
  groups?: string[];
}

export interface LoginResult {
  identity: OidcIdentity;
  tokens: TokenSet;
}

export interface OidcClientsOptions {
  rewrite?: UrlRewrite;
  /** Dev runs Keycloak over http. */
  allowInsecure?: boolean;
  /** Discovery cache lifetime. */
  cacheTtlMs?: number;
}

/** BFF side of OIDC (Authorization Code + PKCE, state, nonce) for many issuers, using openid-client v6. */
export class OidcClients {
  readonly #configs = new Map<string, { at: number; config: Promise<client.Configuration> }>();

  constructor(private readonly opts: OidcClientsOptions = {}) {}

  config(s: TenantOidcSettings): Promise<client.Configuration> {
    const key = `${s.issuer}|${s.clientId}|${s.clientSecret}`;
    const ttl = this.opts.cacheTtlMs ?? 5 * 60_000;
    const hit = this.#configs.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.config;
    const config = client
      .discovery(new URL(s.issuer), s.clientId, s.clientSecret, client.ClientSecretBasic(s.clientSecret), {
        [client.customFetch]: rewritingFetch(this.opts.rewrite),
        execute: this.opts.allowInsecure ? [client.allowInsecureRequests] : [],
      })
      .catch((e: unknown) => {
        this.#configs.delete(key);
        throw e;
      });
    this.#configs.set(key, { at: Date.now(), config });
    return config;
  }

  async startLogin(s: TenantOidcSettings, redirectUri: string, returnTo: string): Promise<{ url: URL; state: LoginState }> {
    const config = await this.config(s);
    const codeVerifier = client.randomPKCECodeVerifier();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: redirectUri,
      scope: 'openid profile email',
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    return { url, state: { state, nonce, codeVerifier, redirectUri, returnTo, issuer: s.issuer, createdAt: Date.now() } };
  }

  /** Exchange the code; validates state, nonce, PKCE and the ID token (issuer, audience, signature). */
  async finishLogin(s: TenantOidcSettings, callbackUrl: URL, st: LoginState): Promise<LoginResult> {
    const config = await this.config(s);
    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      pkceCodeVerifier: st.codeVerifier,
      expectedState: st.state,
      expectedNonce: st.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new Error('No ID token claims');
    return { identity: claimsToIdentity(claims), tokens: toTokenSet(tokens) };
  }

  async refresh(s: TenantOidcSettings, refreshToken: string): Promise<TokenSet> {
    const config = await this.config(s);
    return toTokenSet(await client.refreshTokenGrant(config, refreshToken));
  }

  /** RP-initiated logout URL at the tenant's realm; null when the IdP has no end_session_endpoint. */
  async endSessionUrl(s: TenantOidcSettings, postLogoutRedirectUri: string, idTokenHint?: string): Promise<string | null> {
    const config = await this.config(s);
    if (!config.serverMetadata().end_session_endpoint) return null;
    const params: Record<string, string> = { post_logout_redirect_uri: postLogoutRedirectUri, client_id: s.clientId };
    if (idTokenHint) params.id_token_hint = idTokenHint;
    return client.buildEndSessionUrl(config, params).href;
  }
}

function toTokenSet(t: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers): TokenSet {
  const expiresIn = t.expiresIn();
  const claims = t.id_token ? (t.claims() as Record<string, unknown> | undefined) : undefined;
  const groups = Array.isArray(claims?.groups) ? claims.groups.filter((g): g is string => typeof g === 'string') : undefined;
  return {
    ...(groups ? { groups } : {}),
    accessToken: t.access_token,
    ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}),
    ...(t.id_token ? { idToken: t.id_token } : {}),
    ...(expiresIn !== undefined ? { accessExpiresAt: Date.now() + expiresIn * 1000 } : {}),
  };
}
