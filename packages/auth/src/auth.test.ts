import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { BearerTokenError, BearerVerifier, Sealer, claimsToIdentity, rewriteUrl } from './index.js';

const SECRET = 'x'.repeat(40);

describe('Sealer', () => {
  it('round-trips and detects tampering or another purpose', () => {
    const s = new Sealer(SECRET, 'tokens');
    const sealed = s.seal('hello');
    expect(s.open(sealed)).toBe('hello');
    expect(new Sealer(SECRET, 'other').open(sealed)).toBeNull();
    expect(s.open(sealed.slice(0, -2) + 'AA')).toBeNull();
    expect(s.open('garbage')).toBeNull();
  });
});

describe('rewriteUrl', () => {
  const rw = { from: 'http://auth.localhost:8180', to: 'http://keycloak:8080' };
  it('rewrites only the public base', () => {
    expect(rewriteUrl('http://auth.localhost:8180/realms/t-acme/x', rw)).toBe('http://keycloak:8080/realms/t-acme/x');
    expect(rewriteUrl('http://auth.localhost:81800/x', rw)).toBe('http://auth.localhost:81800/x');
    expect(rewriteUrl('https://login.example.com/x', rw)).toBe('https://login.example.com/x');
  });
});

describe('claimsToIdentity', () => {
  it('derives a display name', () => {
    expect(claimsToIdentity({ iss: 'i', sub: 's', given_name: 'Alice', family_name: 'Martin' }).displayName).toBe('Alice Martin');
    expect(claimsToIdentity({ iss: 'i', sub: 's', name: 'Bob B', groups: ['hr', 3] }).groups).toEqual(['hr']);
    expect(() => claimsToIdentity({ sub: 's' })).toThrow();
  });
});

describe('BearerVerifier', () => {
  async function issuerFixture(issuer: string) {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const fakeFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer, jwks_uri: `${issuer}/certs` });
      }
      if (url.endsWith('/certs')) return Response.json({ keys: [jwk] });
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const sign = (claims: Record<string, unknown>, iss = issuer) =>
      new SignJWT({ typ: 'Bearer', ...claims })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(iss)
        .setSubject('user-1')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    return { fakeFetch, sign };
  }

  it('accepts a token of the Host tenant issuer and audience', async () => {
    const iss = 'http://auth.localhost:8180/realms/t-acme';
    const { fakeFetch, sign } = await issuerFixture(iss);
    const v = new BearerVerifier({ fetch: fakeFetch });
    const payload = await v.verify(await sign({ aud: ['dms-web', 'account'] }), { issuer: iss, audience: 'dms-web' });
    expect(payload.sub).toBe('user-1');
  });

  it('rejects another tenant issuer, a wrong audience and ID tokens', async () => {
    const acme = 'http://auth.localhost:8180/realms/t-acme';
    const globex = 'http://auth.localhost:8180/realms/t-globex';
    const { fakeFetch, sign } = await issuerFixture(acme);
    const v = new BearerVerifier({ fetch: fakeFetch });
    const acmeToken = await sign({ aud: 'dms-web' });
    await expect(v.verify(acmeToken, { issuer: globex, audience: 'dms-web' })).rejects.toBeInstanceOf(BearerTokenError);
    await expect(v.verify(await sign({ aud: 'other' }), { issuer: acme, audience: 'dms-web' })).rejects.toThrow(/audience/);
    await expect(v.verify(await sign({ aud: 'dms-web', typ: 'ID' }), { issuer: acme, audience: 'dms-web' })).rejects.toThrow(/access token/);
  });
});
