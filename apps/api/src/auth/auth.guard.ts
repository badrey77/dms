import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AppError, PlatformAuthService, RequestContext } from '@dms/core';
import { AuthService } from './auth.service.js';
import { IS_PUBLIC } from './public.decorator.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard: every route needs a principal (session cookie or bearer of the Host tenant) unless @Public().
 * Cookie-authenticated mutations also need X-CSRF-Token (D-08).
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly ctx: RequestContext,
    private readonly platformAuth: PlatformAuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()])) return true;
    const req = context.switchToHttp().getRequest<Request>();
    // `platform.<base>` serves /platform/v1 only (tenant resolution): bearer of the platform realm, role platform-operator (T7.01).
    if (this.ctx.scope === 'platform') {
      this.ctx.operator = await this.platformAuth.authenticate(req.headers.authorization);
      return true;
    }
    const principal = await this.auth.resolvePrincipal(req);
    if (!principal) throw new AppError('UNAUTHENTICATED');
    if (principal.via === 'session' && !SAFE_METHODS.has(req.method) && !(await this.auth.checkCsrf(req))) {
      throw new AppError('CSRF_TOKEN_INVALID');
    }
    this.ctx.principal = principal;
    context.switchToHttp().getResponse<{ locals: Record<string, unknown> }>().locals.userId = principal.userId;
    return true;
  }
}
