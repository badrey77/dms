import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { MeSchema } from '@dms/contracts';
import { PrincipalDirectory, RequestContext, TenantDb } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class MeDto extends createZodDto(MeSchema, { codec: true }) {}

@ApiTags('me')
@Controller(`${API_V1}/me`)
export class MeController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly directory: PrincipalDirectory,
  ) {}

  @Get()
  @ApiOperation({ operationId: 'getMe', summary: 'The signed-in user, the current tenant, and the user’s groups, roles and permissions' })
  @ZodResponse({ status: 200, type: MeDto })
  @ApiProblem(401, 403)
  async me(): Promise<MeDto> {
    const p = this.ctx.requirePrincipal();
    const t = this.ctx.requireTenant();
    const attrs = await this.db.read((trx) => this.directory.load(trx, t.id, p.userId));
    return {
      user: { id: p.userId, displayName: p.displayName, email: p.email },
      tenant: { slug: t.slug, name: t.name },
      groups: attrs?.groups ?? [],
      roles: attrs?.roles ?? [],
      permissions: [...(attrs?.permissions ?? [])],
    };
  }
}
