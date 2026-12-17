import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from 'jose';
import { rewriteUrl, type UrlRewrite } from './url-rewrite.js';

export interface BearerExpectations {
  /** The Host tenant's issuer. A token from any other issuer is rejected (D-35). */
  issuer: string;
  /** The tenant's client id (`dms-web`), required in `aud` or `azp`. */
  audience: string | string[];
}

export class BearerTokenError extends Error {
  override name = 'BearerTokenError';
}

export interface BearerVerifierOptions {
  rewrite?: UrlRewrite;
  clockToleranceSec?: number;
  fetch?: typeof fetch;
}

/** Validates `Authorization: Bearer <JWT>` against the tenant issuer's JWKS (jose). */
export class BearerVerifier {
  readonly #jwks = new Map<string, Promise<ReturnType<typeof createRemoteJWKSet>>>();

  constructor(private readonly opts: BearerVerifierOptions = {}) {}

  async verify(token: string, expect: BearerExpectations): Promise<JWTPayload> {
    // Cheap pre-check: never fetch JWKS for a token that names another issuer.
    const iss = unverifiedIssuer(token);
    if (iss !== expect.issuer) throw new BearerTokenError('Token issuer does not match this tenant');
    const jwks = await this.jwksFor(expect.issuer);
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: expect.issuer,
        clockTolerance: this.opts.clockToleranceSec ?? 30,
        algorithms: ['RS256', 'PS256', 'ES256'],
      });
      const aud = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
      const accepted = Array.isArray(expect.audience) ? expect.audience : [expect.audience];
      if (!accepted.some((a) => aud.includes(a) || payload.azp === a)) {
        throw new BearerTokenError('Token audience does not match this tenant client');
      }
      if (payload.typ !== undefined && payload.typ !== 'Bearer') throw new BearerTokenError('Not an access token');
      return payload;
    } catch (e) {
      if (e instanceof BearerTokenError) throw e;
      throw new BearerTokenError((e as Error).message);
    }
  }

  private jwksFor(issuer: string): Promise<ReturnType<typeof createRemoteJWKSet>> {
    let p = this.#jwks.get(issuer);
    if (!p) {
      const f = this.opts.fetch ?? fetch;
      p = (async () => {
        const res = await f(rewriteUrl(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, this.opts.rewrite));
        if (!res.ok) throw new BearerTokenError(`Discovery failed for ${issuer}: ${res.status}`);
        const meta = (await res.json()) as { issuer?: string; jwks_uri?: string };
        if (meta.issuer !== issuer || !meta.jwks_uri) throw new BearerTokenError(`Bad discovery document for ${issuer}`);
        return createRemoteJWKSet(new URL(rewriteUrl(meta.jwks_uri, this.opts.rewrite)), {
          [customFetch]: (url, init) => f(url, init),
        });
      })();
      p.catch(() => this.#jwks.delete(issuer));
      this.#jwks.set(issuer, p);
    }
    return p;
  }
}

function unverifiedIssuer(token: string): string | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { iss?: unknown };
    return typeof claims.iss === 'string' ? claims.iss : undefined;
  } catch {
    return undefined;
  }
}
