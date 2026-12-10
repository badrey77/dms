import { Inject, Injectable, type LoggerService, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { RequestContext } from '@dms/core';
import { currentTraceId, withContext, type Logger } from '@dms/observability';

/** Nest's internal logger routed to pino. */
export class PinoNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}
  log(message: unknown, context?: string) {
    this.logger.info({ context }, String(message));
  }
  error(message: unknown, trace?: string, context?: string) {
    this.logger.error({ context, trace }, String(message));
  }
  warn(message: unknown, context?: string) {
    this.logger.warn({ context }, String(message));
  }
  debug(message: unknown, context?: string) {
    this.logger.debug({ context }, String(message));
  }
  verbose(message: unknown, context?: string) {
    this.logger.trace({ context }, String(message));
  }
}

export const ROOT_LOGGER = Symbol('ROOT_LOGGER');

/**
 * One access-log line per request with requestId, tenantId, userId and traceId; echoes X-Request-Id.
 * Mounted after CLS (request id) and tenant resolution.
 */
@Injectable()
export class RequestLoggingMiddleware implements NestMiddleware {
  constructor(
    private readonly ctx: RequestContext,
    @Inject(ROOT_LOGGER) private readonly root: Logger,
  ) {}

  use(req: Request, res: Response, next: NextFunction): void {
    const start = process.hrtime.bigint();
    const requestId = this.ctx.requestId;
    const traceId = currentTraceId();
    if (requestId) res.setHeader('X-Request-Id', requestId);
    res.on('finish', () => {
      // CLS is not reliable inside 'finish': tenant resolution and the auth guard copy ids to res.locals.
      const locals = res.locals as { tenantId?: string; tenantSlug?: string; userId?: string };
      const log = withContext(this.root, {
        requestId,
        tenantId: locals.tenantId,
        tenantSlug: locals.tenantSlug,
        userId: locals.userId,
        traceId,
      });
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const line = { req: { method: req.method, url: req.originalUrl.split('?')[0] }, res: { statusCode: res.statusCode }, ms: Math.round(ms) };
      if (res.statusCode >= 500) log.error(line, 'request failed');
      else log.info(line, 'request');
    });
    next();
  }
}
