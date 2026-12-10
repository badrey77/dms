import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { MeSchema } from '@dms/contracts';
import { RequestContext } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class MeDto extends createZodDto(MeSchema, { codec: true }) {}

@ApiTags('me')
@Controller(`${API_V1}/me`)
export class MeController {
  constructor(private readonly ctx: RequestContext) {}

  @Get()
  @ApiOperation({ operationId: 'getMe', summary: 'The signed-in user and the current tenant' })
  @ZodResponse({ status: 200, type: MeDto })
  @ApiProblem(401)
  me(): MeDto {
    const p = this.ctx.requirePrincipal();
    const t = this.ctx.requireTenant();
    return { user: { id: p.userId, displayName: p.displayName, email: p.email }, tenant: { slug: t.slug, name: t.name } };
  }
}
