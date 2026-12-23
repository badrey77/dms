import { Controller, Get, Inject, Query, Req, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { Env } from '@dms/config';
import { ENV, TenantDirectory } from '@dms/core';
import { Public } from '../auth/public.decorator.js';

/** Hostnames of a devMS install that are not tenants (Caddy routes them to Keycloak, the platform console and MinIO). */
export const SERVICE_HOSTS = ['auth', 'platform', 's3'] as const;

/**
 * Decide whether Caddy may obtain a certificate for `domain` (on_demand_tls `ask`): the service hosts of BASE_DOMAIN and
 * `<slug>.<BASE_DOMAIN>` of a tenant that exists. Pure apart from the `tenantExists` lookup. Anything else is refused,
 * so random hostnames pointed at the server cannot burn Let's Encrypt quota.
 */
export async function tlsAskAllows(domain: string, baseDomain: string, tenantExists: (slug: string) => Promise<boolean>): Promise<boolean> {
  const d = domain.trim().toLowerCase().replace(/\.$/, '');
  const base = baseDomain.trim().toLowerCase();
  if (!d || !base || !d.endsWith(`.${base}`)) return false;
  const label = d.slice(0, -(base.length + 1));
  if (!/^[a-z0-9-]+$/.test(label)) return false; // exactly one label below the base domain
  if ((SERVICE_HOSTS as readonly string[]).includes(label)) return true;
  return tenantExists(label);
}

/**
 * `GET /internal/tls-ask?domain=<host>`: for Caddy only (docker network). Caddy never proxies `/internal/*` (the Caddyfile
 * answers 404), and requests that went through a proxy (X-Forwarded-For) are refused here too.
 */
@ApiExcludeController()
@Public()
@Controller('internal')
export class TlsAskController {
  constructor(
    private readonly directory: TenantDirectory,
    @Inject(ENV) private readonly env: Env,
  ) {}

  @Get('tls-ask')
  async ask(@Query('domain') domain: string | undefined, @Req() req: Request, @Res() res: Response): Promise<void> {
    if (req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) {
      res.status(403).type('text/plain').send('forbidden');
      return;
    }
    const ok = await tlsAskAllows(domain ?? '', this.env.BASE_DOMAIN, async (slug) => (await this.directory.bySlug(slug))?.status === 'active');
    res.status(ok ? 200 : 404).type('text/plain').send(ok ? 'ok' : 'no');
  }
}
