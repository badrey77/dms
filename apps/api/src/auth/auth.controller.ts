import { Audited } from '../http/audited.js';
import { Controller, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import { ApiFoundResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { LoginQuerySchema, LogoutResultSchema, SessionSchema } from '@dms/contracts';
import { AppError } from '@dms/core';
import { ApiProblem } from '../http/openapi.decorators.js';
import { AuthService } from './auth.service.js';
import { Public } from './public.decorator.js';

class LoginQueryDto extends createZodDto(LoginQuerySchema) {}
class SessionDto extends createZodDto(SessionSchema, { codec: true }) {}
class LogoutResultDto extends createZodDto(LogoutResultSchema, { codec: true }) {}

/** BFF endpoints (D-08, D-35), unversioned and same-origin with the SPA. */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Get('login')
  @ApiOperation({ operationId: 'login', summary: "Redirect to the Host tenant's identity provider (realm t-<slug>)" })
  @ApiFoundResponse({ description: 'Redirect to the authorization endpoint' })
  async login(@Query() q: LoginQueryDto, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.auth.startLogin(req, res, q.returnTo);
  }

  @Public()
  @Get('callback')
  @ApiOperation({ operationId: 'authCallback', summary: 'OIDC redirect URI: completes login, sets the session cookie, redirects to returnTo' })
  @ApiFoundResponse({ description: 'Redirect to returnTo' })
  @ApiProblem(401)
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.auth.finishLogin(req, res);
  }

  @Public()
  @Get('session')
  @ApiOperation({ operationId: 'getSession', summary: 'Current BFF session (cookie)' })
  @ZodResponse({ status: 200, type: SessionDto })
  @ApiUnauthorizedResponse({ description: 'Not signed in (problem+json UNAUTHENTICATED)' })
  async session(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<SessionDto> {
    res.setHeader('Cache-Control', 'no-store');
    const s = await this.auth.session(req);
    if (!s) throw new AppError('UNAUTHENTICATED');
    return s;
  }

  @Public()
  @Post('logout')
  @Audited('auth.logout', { by: 'interceptor' })
  @HttpCode(200)
  @ApiOperation({ operationId: 'logout', summary: 'End the session (requires X-CSRF-Token = dms_csrf cookie); returns the IdP logout URL' })
  @ZodResponse({ status: 200, type: LogoutResultDto })
  @ApiProblem(403)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<LogoutResultDto> {
    return this.auth.logout(req, res);
  }
}
