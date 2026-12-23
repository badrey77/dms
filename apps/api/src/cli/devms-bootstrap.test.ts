import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '@dms/config';
import { formatResult, generatePassword, parseBootstrapArgs, renderPlatformRealm, runBootstrap, type KcPort } from './devms-bootstrap.js';

const env = loadConfig({
  NODE_ENV: 'production',
  SECRETS_KEY: 'x'.repeat(40),
  COOKIE_SECURE: 'true',
  BASE_DOMAIN: 'dms.example.com',
  TENANT_ORIGINS: 'https://{slug}.dms.example.com',
});
const template = {
  realm: 'platform',
  clients: [{ clientId: 'dms-console', redirectUris: ['http://platform.localhost:8080/*'] }],
  users: [{ username: 'operator', email: 'operator@dms.localhost', credentials: [{ type: 'password', value: 'demo' }] }],
};

function fakeKc(over: Partial<{ platform: boolean; admin: boolean }> = {}) {
  const kc = {
    realmExists: vi.fn(async () => over.platform ?? false),
    createRealm: vi.fn(async () => undefined),
    findUserByEmail: vi.fn(async () => (over.admin ? 'uid' : null)),
    createInvitedUser: vi.fn(async () => 'new-id'),
    setPassword: vi.fn(async () => undefined),
    updateRealm: vi.fn(async () => undefined),
  };
  return kc satisfies KcPort;
}

describe('parseBootstrapArgs', () => {
  it('parses and validates', () => {
    expect(parseBootstrapArgs(['--slug', 'Acme', '--name', 'Acme SA', '--admin-email', 'a@b.co'])).toEqual({ slug: 'acme', name: 'Acme SA', adminEmail: 'a@b.co', lang: 'en' });
    expect(() => parseBootstrapArgs(['--slug', 'auth', '--name', 'x', '--admin-email', 'a@b.co'])).toThrow(/reserved/);
    expect(() => parseBootstrapArgs(['--slug', 'acme', '--name', 'x', '--admin-email', 'nope'])).toThrow(/admin-email/);
    expect(() => parseBootstrapArgs(['--slug', 'acme', '--name', 'x', '--admin-email', 'a@b.co', '--lang', 'de'])).toThrow(/lang/);
    expect(() => parseBootstrapArgs(['--slug', 'acme', '--admin-email', 'a@b.co'])).toThrow(/--name/);
  });
});

describe('generatePassword', () => {
  it('is 24 chars with lower, upper and digit, and differs between calls', () => {
    const a = generatePassword();
    expect(a).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(a).toMatch(/[a-z]/);
    expect(a).toMatch(/[A-Z]/);
    expect(a).toMatch(/\d/);
    expect(generatePassword()).not.toBe(a);
  });
});

describe('renderPlatformRealm', () => {
  it('uses the platform host, the generated operator password and no demo credentials', () => {
    const r = renderPlatformRealm(template, { env, operatorPassword: 'S3cret' }) as { clients: { redirectUris: string[] }[]; users: { credentials: { value: string }[]; email: string }[]; sslRequired: string };
    expect(r.clients[0]!.redirectUris).toEqual(['https://platform.dms.example.com/*']);
    expect(r.users[0]!.credentials).toEqual([{ type: 'password', value: 'S3cret', temporary: false }]);
    expect(r.users[0]!.email).toBe('operator@dms.example.com');
    expect(r.users[0]).toMatchObject({ firstName: 'Platform', lastName: 'Operator' });
    expect(r.sslRequired).toBe('external');
    expect(JSON.stringify(r)).not.toContain('"demo"');
  });
});

describe('runBootstrap', () => {
  const args = { slug: 'acme', name: 'Acme', adminEmail: 'Boss@Acme.com', lang: 'fr' as const };
  const provision = vi.fn(async () => ({ slug: 'acme', realm: 't-acme' }));

  it('creates platform realm, tenant and the admin with a temporary password', async () => {
    const kc = fakeKc();
    const res = await runBootstrap({ kc, provision, env, platformTemplate: template, operatorPassword: 'op-pass', newPassword: () => 'Temp1234' }, args);
    expect(kc.createRealm).toHaveBeenCalledOnce();
    expect(provision).toHaveBeenCalledWith({ slug: 'acme', name: 'Acme', adminEmail: 'Boss@Acme.com', actor: 'devms' });
    expect(kc.updateRealm).toHaveBeenCalledWith('t-acme', { defaultLocale: 'fr' });
    expect(kc.createInvitedUser).toHaveBeenCalledWith('t-acme', { email: 'Boss@Acme.com', requiredActions: ['UPDATE_PASSWORD'] });
    expect(kc.setPassword).toHaveBeenCalledWith('t-acme', 'new-id', 'Temp1234', true);
    expect(res).toMatchObject({ adminCreated: true, adminPassword: 'Temp1234', operatorCreated: true, adminUser: 'boss@acme.com' });
    expect(formatResult(res)).toContain('DEVMS_ADMIN_PASSWORD=Temp1234');
  });

  it('is idempotent: nothing is recreated and no password is printed on a re-run', async () => {
    const kc = fakeKc({ platform: true, admin: true });
    const res = await runBootstrap({ kc, provision, env, platformTemplate: template }, { ...args, lang: 'en' });
    expect(kc.createRealm).not.toHaveBeenCalled();
    expect(kc.createInvitedUser).not.toHaveBeenCalled();
    expect(kc.setPassword).not.toHaveBeenCalled();
    expect(res.adminCreated).toBe(false);
    expect(formatResult(res)).not.toContain('PASSWORD');
  });

  it('refuses to create the platform realm without an operator password', async () => {
    await expect(runBootstrap({ kc: fakeKc(), provision, env, platformTemplate: template }, args)).rejects.toThrow(/DEVMS_OPERATOR_PASSWORD/);
  });
});
