import { Controller, Get, Inject, Injectable, Res, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { finalize, type Observable } from 'rxjs';
import { Metrics } from '@dms/observability';
import { Public } from '../auth/public.decorator.js';

export const METRICS = Symbol('METRICS');

/** HTTP duration by method, route template and status (never tenant or raw URL: D-30 cardinality rule). */
@Injectable()
export class HttpMetricsInterceptor implements NestInterceptor {
  readonly #duration: ReturnType<Metrics['httpServerDuration']>;

  constructor(@Inject(METRICS) metrics: Metrics) {
    this.#duration = metrics.httpServerDuration();
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const start = process.hrtime.bigint();
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      finalize(() => {
        const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
        this.#duration.observe({ method: req.method, route, status: String(res.statusCode) }, Number(process.hrtime.bigint() - start) / 1e9);
      }),
    );
  }
}

@ApiExcludeController()
@Public()
@Controller('metrics')
export class MetricsController {
  constructor(@Inject(METRICS) private readonly metrics: Metrics) {}

  @Get()
  async render(@Res() res: Response): Promise<void> {
    res.type(this.metrics.contentType()).send(await this.metrics.render());
  }
}
