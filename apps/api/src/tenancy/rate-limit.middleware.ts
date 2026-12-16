import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { PROBLEM_CONTENT_TYPE, problem } from '@dms/contracts';
import { QuotaService, RequestContext } from '@dms/core';

/**
 * Per-tenant API rate limit (T7.04, D-38): a token bucket of `apiRatePerMinute` (plan or override) per tenant and
 * process. Over the limit: 429 `RATE_LIMITED` with `Retry-After`. Also counts the call for `tenant_usage_daily`.
 * Runs after tenant resolution; platform hosts and host-agnostic paths are not limited.
 */
@Injectable()
export class RateLimitMiddleware implements NestMiddleware {
  constructor(
    private readonly quotas: QuotaService,
    private readonly ctx: RequestContext,
  ) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    const tenant = this.ctx.scope === 'tenant' ? this.ctx.tenant : undefined;
    if (!tenant) return next();
    try {
      const retryAfter = await this.quotas.consume(tenant.id);
      if (retryAfter > 0) {
        const body = problem('RATE_LIMITED', { instance: req.originalUrl.split('?')[0] ?? '/', detail: `Rate limit reached for this workspace; retry in ${retryAfter} s` });
        res.setHeader('Retry-After', String(retryAfter));
        res.status(body.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(body));
        return;
      }
      next();
    } catch (e) {
      next(e);
    }
  }
}
