import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, exportJWK, generateKeyPair, type JWK, type CryptoKey } from 'jose';

export interface IssuedTokenOptions {
  subject: string;
  email?: string;
  name?: string;
  groups?: string[];
  audience?: string | string[];
  expiresIn?: string;
  /** Override claims, e.g. `typ: 'ID'`. */
  claims?: Record<string, unknown>;
}

/**
 * A local OIDC issuer for tests: one RS256 key per realm, served as discovery + JWKS at
 * `http://127.0.0.1:<port>/realms/<realm>`, mimicking Keycloak's layout (test JWT issuer per tenant, T0.10).
 */
export class TestIssuer {
  readonly #keys = new Map<string, { privateKey: CryptoKey; jwk: JWK }>();
  #server: Server | undefined;
  #base = '';

  static async start(): Promise<TestIssuer> {
    const issuer = new TestIssuer();
    await issuer.#listen();
    return issuer;
  }

  /** Base URL, e.g. http://127.0.0.1:54321 (use as KEYCLOAK_PUBLIC_URL and KEYCLOAK_INTERNAL_URL). */
  get baseUrl(): string {
    return this.#base;
  }

  issuerFor(realm: string): string {
    return `${this.#base}/realms/${realm}`;
  }

  async #listen(): Promise<void> {
    this.#server = createServer((req, res) => {
      void (async () => {
        const m = /^\/realms\/([^/]+)\/(\.well-known\/openid-configuration|protocol\/openid-connect\/certs)$/.exec(req.url ?? '');
        if (!m) {
          res.writeHead(404).end();
          return;
        }
        const realm = m[1]!;
        const key = await this.#key(realm);
        const iss = this.issuerFor(realm);
        const body =
          m[2] === 'protocol/openid-connect/certs'
            ? { keys: [key.jwk] }
            : {
                issuer: iss,
                authorization_endpoint: `${iss}/protocol/openid-connect/auth`,
                token_endpoint: `${iss}/protocol/openid-connect/token`,
                jwks_uri: `${iss}/protocol/openid-connect/certs`,
                end_session_endpoint: `${iss}/protocol/openid-connect/logout`,
                response_types_supported: ['code'],
                subject_types_supported: ['public'],
                id_token_signing_alg_values_supported: ['RS256'],
                code_challenge_methods_supported: ['S256'],
              };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      })();
    });
    await new Promise<void>((resolve) => this.#server!.listen(0, '127.0.0.1', resolve));
    this.#base = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async #key(realm: string) {
    let k = this.#keys.get(realm);
    if (!k) {
      const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
      k = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: `${realm}-k1`, alg: 'RS256', use: 'sig' } };
      this.#keys.set(realm, k);
    }
    return k;
  }

  /** An access token of `realm` (Keycloak-like: typ Bearer, aud dms-web by default). */
  async accessToken(realm: string, opts: IssuedTokenOptions): Promise<string> {
    const key = await this.#key(realm);
    return new SignJWT({
      typ: 'Bearer',
      azp: 'dms-web',
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.groups ? { groups: opts.groups } : {}),
      ...opts.claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: key.jwk.kid! })
      .setIssuer(this.issuerFor(realm))
      .setSubject(opts.subject)
      .setAudience(opts.audience ?? 'dms-web')
      .setIssuedAt()
      .setExpirationTime(opts.expiresIn ?? '5m')
      .sign(key.privateKey);
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
  }
}
