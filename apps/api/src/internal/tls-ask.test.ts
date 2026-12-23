import { describe, expect, it } from 'vitest';
import { TlsAskController, tlsAskAllows } from './tls-ask.controller.js';

const exists = async (slug: string): Promise<boolean> => slug === 'acme';

describe('tlsAskAllows', () => {
  it('allows service hosts and existing tenants only', async () => {
    for (const d of ['auth.dms.example.com', 'platform.dms.example.com', 's3.dms.example.com', 'acme.dms.example.com', 'ACME.DMS.EXAMPLE.COM.']) {
      expect(await tlsAskAllows(d, 'dms.example.com', exists)).toBe(true);
    }
  });
  it('refuses unknown tenants, other domains, the bare base and nested labels', async () => {
    for (const d of ['ghost.dms.example.com', 'acme.evil.com', 'dms.example.com', 'a.acme.dms.example.com', '', 'acme.dms.example.com.evil.com', 'x_y.dms.example.com']) {
      expect(await tlsAskAllows(d, 'dms.example.com', exists)).toBe(false);
    }
  });
});

describe('TlsAskController', () => {
  const reply = () => {
    const r = { code: 0, body: '', status(c: number) { this.code = c; return this; }, type() { return this; }, send(b: string) { this.body = b; return this; } };
    return r;
  };
  const make = () => new TlsAskController({ bySlug: async (s: string) => (s === 'acme' ? { status: 'active' } : s === 'old' ? { status: 'suspended' } : null) } as never, { BASE_DOMAIN: 'd.test' } as never);

  it('answers 200 / 404 / 403 (proxied)', async () => {
    const c = make();
    let r = reply();
    await c.ask('acme.d.test', { headers: {} } as never, r as never);
    expect(r.code).toBe(200);
    r = reply();
    await c.ask('old.d.test', { headers: {} } as never, r as never);
    expect(r.code).toBe(404);
    r = reply();
    await c.ask('acme.d.test', { headers: { 'x-forwarded-for': '1.2.3.4' } } as never, r as never);
    expect(r.code).toBe(403);
  });
});
