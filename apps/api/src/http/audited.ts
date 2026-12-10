import { Injectable, SetMetadata, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { from, mergeMap, type Observable } from 'rxjs';
import { AuditService } from '@dms/core';

export const AUDITED = 'dms:audited';

export interface AuditedMeta {
  /** `<resource>.<verb_snake>`, e.g. `folder.created`. */
  action: string;
  /**
   * `service` (default): the domain service writes the audit row in its own transaction (with diffs).
   * `interceptor`: the AuditInterceptor writes one row after a successful response (routes without a service tx).
   */
  by: 'service' | 'interceptor';
}

/**
 * Every mutating route (POST/PUT/PATCH/DELETE) must carry `@Audited` (T1.03); a reflection test fails on any
 * route without it. Denials are audited by the resource loaders, not here.
 */
export function Audited(action: string, opts: { by?: AuditedMeta['by'] } = {}) {
  return SetMetadata(AUDITED, { action, by: opts.by ?? 'service' } satisfies AuditedMeta);
}

/** Writes the audit row for `@Audited(..., { by: 'interceptor' })` routes after they succeed. */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.get<AuditedMeta | undefined>(AUDITED, context.getHandler());
    if (!meta || meta.by !== 'interceptor') return next.handle();
    const req = context.switchToHttp().getRequest<Request>();
    const id = typeof req.params?.id === 'string' ? req.params.id : null;
    return next.handle().pipe(
      mergeMap((body) =>
        from(
          this.audit
            .recordStandalone({ action: meta.action, resourceType: meta.action.split('.')[0]!, resourceId: id, details: { method: req.method } })
            .then(() => body),
        ),
      ),
    );
  }
}
