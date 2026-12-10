import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { PROBLEM_CONTENT_TYPE, problem, type ErrorCode } from '@dms/contracts';
import { RequestContext, TenantDirectory } from '@dms/core';
import { PLATFORM_V1, isHostAgnostic } from '../http/routes.js';

function send(res: Response, code: ErrorCode, instance: string, detail?: string): void {
  const body = problem(code, { instance, ...(detail ? { detail } : {}) });
  res.status(body.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(body));
}

/**
 * Tenant resolution (T0.13, D-35): Host → tenant_domain (cached 60 s) → CLS TenantContext.
 *   unknown host            → 404 TENANT_NOT_FOUND
 *   suspended tenant        → 403 TENANT_SUSPENDED
 *   not yet active / gone   → 404 TENANT_NOT_FOUND
 *   platform.<base> host    → only /platform/v1/** (404 otherwise); tenant hosts never serve /platform/v1
 * /health/** and /metrics answer on any host.
 */
@Injectable()
export class TenantResolutionMiddleware implements NestMiddleware {
  constructor(
    private readonly directory: TenantDirectory,
    private readonly ctx: RequestContext,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const path = req.originalUrl.split('?')[0] ?? '/';
    if (isHostAgnostic(path)) return next();
    try {
      const host = req.headers['x-forwarded-host'] && req.app.get('trust proxy') ? String(req.headers['x-forwarded-host']).split(',')[0] : req.headers.host;
      const r = await this.directory.resolveHost(host);
      const isPlatformPath = path === `/${PLATFORM_V1}` || path.startsWith(`/${PLATFORM_V1}/`);
      if (r.kind === 'platform') {
        if (!isPlatformPath) return send(res, 'NOT_FOUND', path, 'The platform host serves /platform/v1 only');
        this.ctx.scope = 'platform';
        return next();
      }
      if (r.kind === 'unknown') return send(res, 'TENANT_NOT_FOUND', path);
      if (isPlatformPath) return send(res, 'NOT_FOUND', path);
      const t = r.tenant;
      if (t.status === 'suspended') return send(res, 'TENANT_SUSPENDED', path);
      if (t.status !== 'active') return send(res, 'TENANT_NOT_FOUND', path);
      this.ctx.tenant = t;
      res.locals.tenantId = t.id;
      res.locals.tenantSlug = t.slug;
      this.ctx.scope = 'tenant';
      next();
    } catch (e) {
      next(e);
    }
  }
}
