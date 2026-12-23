import { describe, expect, it } from 'vitest';
import { loadRealmTemplate, realmUpgradePatch, renderRealmTemplate } from './realm-template.js';
import { TenantDirectory } from './tenant-directory.service.js';
import { validateSlug } from './types.js';
import { displayPath, pathLabel } from '../repository/folder-paths.js';

describe('validateSlug', () => {
  it('accepts tenant slugs and rejects reserved or malformed ones', () => {
    expect(validateSlug('acme')).toBeNull();
    expect(validateSlug('globex-2')).toBeNull();
    expect(validateSlug('platform')).toMatch(/reserved/);
    expect(validateSlug('Acme')).not.toBeNull();
    expect(validateSlug('a')).not.toBeNull();
    expect(validateSlug('-acme')).not.toBeNull();
  });
});

describe('TenantDirectory.normalizeHost', () => {
  it('lowercases and strips the port', () => {
    expect(TenantDirectory.normalizeHost('ACME.localhost:8080')).toBe('acme.localhost');
    expect(TenantDirectory.normalizeHost('acme.localhost.')).toBe('acme.localhost');
    expect(TenantDirectory.normalizeHost(undefined)).toBe('');
  });
});

describe('realm template (infra/keycloak/tenant-realm-template.json)', () => {
  it('renders every placeholder and expands origins', async () => {
    const realm = renderRealmTemplate(await loadRealmTemplate(), {
      slug: 'acme',
      tenantName: 'Acme Corp',
      clientSecret: 's3cret',
      smtpHost: 'mailpit',
      smtpPort: '1025',
      sslRequired: 'none',
      origins: ['http://acme.localhost:8080', 'http://acme.localhost:5173'],
    }) as { realm: string; displayName: string; clients: { clientId: string; secret: string; redirectUris: string[]; attributes: Record<string, string> }[] };
    expect(realm.realm).toBe('t-acme');
    expect(realm.displayName).toBe('Acme Corp');
    const web = realm.clients.find((c) => c.clientId === 'dms-web')!;
    expect(web.secret).toBe('s3cret');
    expect(web.redirectUris).toEqual(['http://acme.localhost:8080/auth/callback', 'http://acme.localhost:5173/auth/callback']);
    expect(web.attributes['post.logout.redirect.uris']).toBe('http://acme.localhost:8080/*##http://acme.localhost:5173/*');
    expect(web.attributes['pkce.code.challenge.method']).toBe('S256');
  });

  it('enables the login languages en, fr and ar (Arabic is right to left)', async () => {
    const realm = renderRealmTemplate(await loadRealmTemplate(), {
      slug: 'acme', tenantName: 'Acme', clientSecret: 's', smtpHost: 'h', smtpPort: '1', sslRequired: 'none', origins: ['http://acme.localhost:8080'],
    }) as { internationalizationEnabled: boolean; supportedLocales: string[]; defaultLocale: string };
    expect(realm.internationalizationEnabled).toBe(true);
    expect(realm.supportedLocales).toEqual(['en', 'fr', 'ar']);
    expect(realm.defaultLocale).toBe('en');
  });

  it('fails on an unknown placeholder', () => {
    expect(() =>
      renderRealmTemplate({ x: '${nope}' }, { slug: 'a', tenantName: 'A', clientSecret: 's', smtpHost: 'h', smtpPort: '1', sslRequired: 'none', origins: [] }),
    ).toThrow(/nope/);
  });
});

describe('folder paths', () => {
  it('uses dashless uuids as ltree labels and names for display', () => {
    expect(pathLabel('0190f1d2-0000-7000-8000-000000000001')).toBe('0190f1d2000070008000000000000001');
    expect(displayPath(['Acme Corp', 'Finance'])).toBe('/Acme Corp/Finance');
  });
});

describe('realmUpgradePatch (existing realms get the template v2 login languages)', () => {
  it('upgrades a v1 realm to en/fr/ar and keeps its own locales, default and attributes', async () => {
    const template = await loadRealmTemplate();
    const up = realmUpgradePatch(template, { attributes: { 'dms.tenantSlug': 'acme' }, supportedLocales: ['de'], defaultLocale: 'de' });
    expect(up).toMatchObject({ from: 1, to: 2 });
    expect(up!.patch).toMatchObject({
      loginTheme: 'dms',
      internationalizationEnabled: true,
      supportedLocales: ['de', 'en', 'fr', 'ar'],
      defaultLocale: 'de',
      attributes: { 'dms.tenantSlug': 'acme', 'dms.templateVersion': '2' },
    });
  });
  it('leaves a current realm alone', async () => {
    expect(realmUpgradePatch(await loadRealmTemplate(), { attributes: { 'dms.templateVersion': '2' } })).toBeNull();
  });
});
