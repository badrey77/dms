import { describe, expect, it } from 'vitest';
import { AuthCookies, safeReturnTo } from './auth/cookies.js';
import { parseTenantCreateArgs } from './cli/tenant-create.js';
import { FIELD_ERROR_CODES as CONTRACT_FIELD_ERRORS, TEMPLATE_FIELD_TYPES } from '@dms/contracts';
import { FIELD_ERROR_CODES, FIELD_TYPES } from '@dms/domain/metadata';

describe('metadata catalogues (T4.01)', () => {
  it('contracts and domain list the same field types and field error codes', () => {
    expect([...TEMPLATE_FIELD_TYPES]).toEqual([...FIELD_TYPES]);
    expect([...CONTRACT_FIELD_ERRORS]).toEqual([...FIELD_ERROR_CODES]);
  });
});

describe('safeReturnTo', () => {
  it('only allows same-origin paths', () => {
    expect(safeReturnTo('/browse/1?x=1')).toBe('/browse/1?x=1');
    for (const bad of ['//evil.com', 'https://evil.com', '/\\evil', 'browse', undefined, '/a\r\nSet-Cookie: x']) {
      expect(safeReturnTo(bad)).toBe('/');
    }
  });
});

describe('AuthCookies', () => {
  it('uses dms_sid in dev and __Host- prefixed names when secure', () => {
    expect(new AuthCookies(false).session).toBe('dms_sid');
    const secure = new AuthCookies(true);
    expect(secure.session).toBe('__Host-dms_sid');
    expect(secure.sessionOptions(1000)).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(secure.sessionOptions(1000)).not.toHaveProperty('domain');
    expect(secure.csrfOptions(1000).httpOnly).toBe(false);
  });
});

describe('tenant:create arguments', () => {
  it('parses local users and a brokered IdP', () => {
    const input = parseTenantCreateArgs([
      'globex',
      '--name',
      'Globex Inc',
      '--idp',
      'oidc:http://auth.localhost:8180/realms/ext-globex',
      '--idp-client-id',
      'c',
      '--idp-client-secret',
      's',
      '--idp-name',
      'Globex SSO',
      '--user',
      'alice:Alice Martin',
      '--password',
      'demo',
    ]);
    expect(input).toMatchObject({
      slug: 'globex',
      name: 'Globex Inc',
      idp: { issuer: 'http://auth.localhost:8180/realms/ext-globex', clientId: 'c', clientSecret: 's', displayName: 'Globex SSO' },
      localUsers: [{ username: 'alice', firstName: 'Alice', lastName: 'Martin', email: 'alice@globex.test', password: 'demo' }],
    });
  });

  it('parses Keycloak groups as the 4th --user field (T2.02)', () => {
    const input = parseTenantCreateArgs(['acme', '--name', 'Acme Corp', '--user', 'alice:Alice Martin::finance, hr', '--user', 'bob']);
    expect(input.localUsers).toEqual([
      expect.objectContaining({ username: 'alice', email: 'alice@acme.test', groups: ['finance', 'hr'] }),
      expect.not.objectContaining({ groups: expect.anything() }),
    ]);
  });
});
