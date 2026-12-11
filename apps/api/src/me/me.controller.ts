import { Body, Controller, Get, Headers, Patch, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { MeSchema, PreferencesPatchSchema, PreferencesSchema, RecentDocumentsPageSchema, RecentDocumentsQuerySchema, toETag } from '@dms/contracts';
import { DocumentsService, PreferencesService, PrincipalDirectory, RequestContext, TenantDb } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class MeDto extends createZodDto(MeSchema, { codec: true }) {}
class PreferencesDto extends createZodDto(PreferencesSchema, { codec: true }) {}
class PreferencesPatchDto extends createZodDto(PreferencesPatchSchema) {}
class RecentDocumentsPageDto extends createZodDto(RecentDocumentsPageSchema, { codec: true }) {}
class RecentDocumentsQueryDto extends createZodDto(RecentDocumentsQuerySchema) {}

@ApiTags('me')
@Controller(`${API_V1}/me`)
export class MeController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly directory: PrincipalDirectory,
    private readonly preferences: PreferencesService,
    private readonly documents: DocumentsService,
  ) {}

  @Get()
  @ApiOperation({ operationId: 'getMe', summary: 'The signed-in user, the current tenant, the user’s groups, roles, permissions and preferences' })
  @ZodResponse({ status: 200, type: MeDto })
  @ApiProblem(401, 403)
  async me(): Promise<MeDto> {
    const p = this.ctx.requirePrincipal();
    const t = this.ctx.requireTenant();
    const { attrs, prefs } = await this.db.read(async (trx) => ({
      attrs: await this.directory.load(trx, t.id, p.userId),
      prefs: await this.preferences.load(trx, p.userId),
    }));
    return {
      user: { id: p.userId, displayName: p.displayName, email: p.email },
      tenant: { slug: t.slug, name: t.name },
      groups: attrs?.groups ?? [],
      roles: attrs?.roles ?? [],
      permissions: [...(attrs?.permissions ?? [])],
      preferences: prefs.preferences,
    };
  }

  @Get('preferences')
  @ApiOperation({ operationId: 'getMyPreferences', summary: 'The caller’s preferences, defaults filled in; ETag = row version (0 before the first change)' })
  @ZodResponse({ status: 200, type: PreferencesDto })
  @ApiProblem(401, 403)
  async getPreferences(@Res({ passthrough: true }) res: Response): Promise<PreferencesDto> {
    const r = await this.preferences.get();
    res.setHeader('ETag', toETag(r.etag));
    return r.preferences;
  }

  @Patch('preferences')
  @Audited('user.preferences_updated')
  @ApiOperation({
    operationId: 'updateMyPreferences',
    summary: 'Change some preferences (deep merge; null resets a key to its default). If-Match optional (412 when stale)',
  })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the preferences, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: PreferencesDto })
  @ApiProblem(400, 401, 403, 412)
  async updatePreferences(
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: PreferencesPatchDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PreferencesDto> {
    const r = await this.preferences.patch(body, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.preferences;
  }

  @Get('recent-documents')
  @ApiOperation({
    operationId: 'listMyRecentDocuments',
    summary: 'Documents the caller viewed or downloaded last, newest first, filtered by the caller’s current rights',
  })
  @ZodResponse({ status: 200, type: RecentDocumentsPageDto })
  @ApiProblem(400, 401, 403)
  recentDocuments(@Query() q: RecentDocumentsQueryDto): Promise<RecentDocumentsPageDto> {
    return this.documents.recent(q);
  }
}
