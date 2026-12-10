import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, tenantOrigins } from './index.js';

describe('loadConfig', () => {
  it('applies dev defaults', () => {
    const env = loadConfig({});
    expect(env.PORT).toBe(3000);
    expect(env.COOKIE_SECURE).toBe(false);
    expect(env.TENANT_ORIGINS).toContain('http://{slug}.localhost:8080');
  });

  it('coerces numbers and booleans', () => {
    const env = loadConfig({ PORT: '4000', COOKIE_SECURE: 'true', TENANT_ORIGINS: 'https://{slug}.dms.example' });
    expect(env.PORT).toBe(4000);
    expect(env.COOKIE_SECURE).toBe(true);
    expect(tenantOrigins(env, 'acme')).toEqual(['https://acme.dms.example']);
  });

  it('fails fast listing every invalid variable', () => {
    expect(() => loadConfig({ PORT: 'abc', DATABASE_URL: 'nope' })).toThrow(ConfigError);
    try {
      loadConfig({ PORT: 'abc', DATABASE_URL: 'nope' });
    } catch (e) {
      expect((e as ConfigError).issues.map((i) => i.path).sort()).toEqual(['DATABASE_URL', 'PORT']);
    }
  });

  it('rejects dev secrets in production', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', COOKIE_SECURE: 'true' })).toThrow(/SECRETS_KEY/);
  });
});
