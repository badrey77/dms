import { Injectable, SetMetadata, UseInterceptors, applyDecorators, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiHeader } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { catchError, from, mergeMap, of, type Observable } from 'rxjs';
import { AppError, IdempotencyService, requestHash } from '@dms/core';

export const IDEMPOTENT = 'dms:idempotent';
const KEY_RE = /^[\x21-\x7e]{1,255}$/;
/** Response headers stored with the response and replayed. */
const REPLAYED_HEADERS = ['location', 'etag'];

/**
 * `Idempotency-Key` handling (T1.08, CONC §4). Required on `POST /ingest`, `POST /uploads` and
 * `POST /documents/{id}/checkin`; optional elsewhere. Replays return the stored status, Location/ETag and body
 * (plus `Idempotent-Replayed: true`); the same key with another request → 422 IDEMPOTENCY_KEY_REUSED.
 */
export function Idempotent(opts: { required?: boolean } = {}) {
  const required = opts.required ?? true;
  return applyDecorators(
    SetMetadata(IDEMPOTENT, { required }),
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({ name: 'Idempotency-Key', required, description: 'Client-generated key (≤ 255 visible ASCII chars); kept 24 h' }),
  );
}

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly store: IdempotencyService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.get<{ required: boolean } | undefined>(IDEMPOTENT, context.getHandler()) ?? { required: true };
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    const key = req.header('idempotency-key');
    if (key === undefined || key === '') {
      if (meta.required) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
      return next.handle();
    }
    if (!KEY_RE.test(key)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key must be 1-255 visible ASCII characters');
    const route = typeof req.route?.path === 'string' ? req.route.path : req.path;
    const hash = requestHash({ method: req.method, route, params: req.params, query: req.query, body: req.body });
    return from(this.store.begin({ method: req.method, route, key, requestHash: hash })).pipe(
      mergeMap((begun) => {
        if (begun.kind === 'replay') {
          const r = begun.response;
          res.status(r.status);
          for (const [h, v] of Object.entries(r.headers)) res.setHeader(h, v);
          res.setHeader('Idempotent-Replayed', 'true');
          return of(r.body);
        }
        return next.handle().pipe(
          mergeMap((body) =>
            from(
              this.store
                .complete(begun.id, {
                  status: res.statusCode,
                  headers: Object.fromEntries(
                    REPLAYED_HEADERS.map((h) => [h, res.getHeader(h)]).filter((e): e is [string, string] => typeof e[1] === 'string'),
                  ),
                  body: body === undefined ? null : JSON.parse(JSON.stringify(body)),
                })
                .then(() => body),
            ),
          ),
          catchError((e: unknown) => from(this.store.abandon(begun.id).then(() => Promise.reject(e)))),
        );
      }),
    );
  }
}
