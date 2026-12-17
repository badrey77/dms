import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Res } from '@nestjs/common';
import { ApiNoContentResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  ApproveSupportAccessSchema,
  CreateIdpSchema,
  IdpListSchema,
  IdpSchema,
  IdpTestResultSchema,
  SetIdpMappersSchema,
  SupportGrantListSchema,
  SupportGrantSchema,
  TenantSettingsSchema,
  TenantUsageSchema,
  TestIdpConfigSchema,
  UpdateIdpSchema,
  UpdateTenantSettingsSchema,
  UploadLogoSchema,
} from '@dms/contracts';
import { AuthorizationService, RequestContext, SupportAccessService, TenantAdminService } from '@dms/core';
import { Public } from '../auth/public.decorator.js';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class SettingsDto extends createZodDto(TenantSettingsSchema) {}
class UpdateSettingsDto extends createZodDto(UpdateTenantSettingsSchema) {}
class UploadLogoDto extends createZodDto(UploadLogoSchema) {}
class UsageDto extends createZodDto(TenantUsageSchema) {}
class IdpDto extends createZodDto(IdpSchema) {}
class IdpListDto extends createZodDto(IdpListSchema) {}
class CreateIdpDto extends createZodDto(CreateIdpSchema) {}
class UpdateIdpDto extends createZodDto(UpdateIdpSchema) {}
class SetMappersDto extends createZodDto(SetIdpMappersSchema) {}
class TestIdpConfigDto extends createZodDto(TestIdpConfigSchema) {}
class TestResultDto extends createZodDto(IdpTestResultSchema) {}
class AliasParamDto extends createZodDto(z.object({ alias: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/) }).meta({ id: 'IdpAliasParam' })) {}
class GrantDto extends createZodDto(SupportGrantSchema, { codec: true }) {}
class GrantListDto extends createZodDto(SupportGrantListSchema, { codec: true }) {}
class GrantParamDto extends createZodDto(z.object({ gid: z.uuid() }).meta({ id: 'TenantSupportGrantParam' })) {}
class ApproveDto extends createZodDto(ApproveSupportAccessSchema) {}

/**
 * Tenant self-service (T7.03, T7.04, T7.07; D-39): settings and branding, upstream identity providers of the
 * workspace realm, usage against quota and approval of support access. All need `admin.tenant` except the public
 * logo. Inviting local users stays `POST /users/invitations`.
 */
@ApiTags('tenant')
@Controller(`${API_V1}/tenant`)
export class TenantAdminController {
  constructor(
    private readonly authz: AuthorizationService,
    private readonly admin: TenantAdminService,
    private readonly support: SupportAccessService,
    private readonly ctx: RequestContext,
  ) {}

  private need(): Promise<unknown> {
    return this.authz.requirePermission('admin.tenant', { type: 'tenant' });
  }

  @Get()
  @ApiOperation({ operationId: 'getTenantSettings', summary: 'Workspace settings: name, plan, domain, branding (admin.tenant)' })
  @ZodResponse({ status: 200, type: SettingsDto })
  @ApiProblem(401, 403)
  async settings(): Promise<SettingsDto> {
    await this.need();
    return this.admin.settings();
  }

  @Patch()
  @Audited('tenant.updated')
  @ApiOperation({ operationId: 'updateTenantSettings', summary: 'Rename the workspace and/or set its default OCR language (admin.tenant); a rename also updates the sign-in realm display name' })
  @ZodResponse({ status: 200, type: SettingsDto })
  @ApiProblem(400, 401, 403)
  async update(@Body() body: UpdateSettingsDto): Promise<SettingsDto> {
    await this.need();
    if (body.name) await this.admin.rename(body.name);
    if (body.ocrLanguage !== undefined) return this.admin.setOcrLanguage(body.ocrLanguage);
    return this.admin.settings();
  }

  @Get('logo')
  @Public()
  @ApiOperation({ operationId: 'getTenantLogo', summary: 'The workspace logo (public: shown on the sign-in page). 404 when none' })
  @ApiOkResponse({ description: 'The image (png, jpeg, webp or svg)', content: { 'image/*': { schema: { type: 'string', format: 'binary' } } } })
  @ApiProblem(404)
  async logo(@Res() res: Response): Promise<void> {
    const l = await this.admin.logo();
    res
      .status(200)
      .setHeader('content-type', l.contentType)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
      .setHeader('cache-control', 'public, max-age=300')
      .send(l.data);
  }

  @Put('logo')
  @Audited('tenant.logo_changed')
  @ApiOperation({ operationId: 'uploadTenantLogo', summary: 'Upload the logo: PNG, JPEG, WebP or SVG as base64, 256 KiB at most (admin.tenant)' })
  @ZodResponse({ status: 200, type: SettingsDto })
  @ApiProblem(400, 401, 403)
  async uploadLogo(@Body() body: UploadLogoDto): Promise<SettingsDto> {
    await this.need();
    return this.admin.setLogo(body.contentType, body.dataBase64);
  }

  @Delete('logo')
  @Audited('tenant.logo_removed')
  @ApiOperation({ operationId: 'removeTenantLogo', summary: 'Remove the logo (admin.tenant)' })
  @ZodResponse({ status: 200, type: SettingsDto })
  @ApiProblem(401, 403)
  async removeLogo(): Promise<SettingsDto> {
    await this.need();
    return this.admin.removeLogo();
  }

  @Get('usage')
  @ApiOperation({ operationId: 'getTenantUsage', summary: 'Usage against the plan quota: storage, documents, users, OCR pages, with the 80% warning flags (admin.tenant)' })
  @ZodResponse({ status: 200, type: UsageDto })
  @ApiProblem(401, 403)
  async usage(): Promise<UsageDto> {
    await this.need();
    return this.admin.usage();
  }

  // ---- identity providers ----

  @Get('idps')
  @ApiOperation({ operationId: 'listIdps', summary: 'Upstream identity providers (OIDC, SAML) of the workspace, with their mappers; secrets are never returned (admin.tenant)' })
  @ZodResponse({ status: 200, type: IdpListDto })
  @ApiProblem(401, 403)
  async idps(): Promise<IdpListDto> {
    await this.need();
    return { items: await this.admin.listIdps() };
  }

  @Post('idps')
  @Audited('idp.created')
  @ApiOperation({
    operationId: 'createIdp',
    summary:
      'Add an OIDC or SAML identity provider through the Keycloak Admin API: the workspace sign-in then offers "Sign in with <name>" (admin.tenant). 409 when the alias exists; 422 IDP_UNREACHABLE when discovery or metadata fails',
  })
  @ZodResponse({ status: 201, type: IdpDto })
  @ApiProblem(400, 401, 403, 409, 422)
  async createIdp(@Body() body: CreateIdpDto): Promise<IdpDto> {
    await this.need();
    return this.admin.createIdp(body);
  }

  @Post('idps/test')
  @HttpCode(200)
  @Audited('idp.tested')
  @ApiOperation({ operationId: 'testIdpConfig', summary: 'Test connection of a not yet saved provider: OIDC discovery and signing keys, or SAML metadata (admin.tenant)' })
  @ZodResponse({ status: 200, type: TestResultDto })
  @ApiProblem(400, 401, 403)
  async testConfig(@Body() body: TestIdpConfigDto): Promise<TestResultDto> {
    await this.need();
    return this.admin.testConfig(body.config);
  }

  @Get('idps/:alias')
  @ApiOperation({ operationId: 'getIdp', summary: 'One identity provider (admin.tenant)' })
  @ZodResponse({ status: 200, type: IdpDto })
  @ApiProblem(401, 403, 404)
  async idp(@Param() p: AliasParamDto): Promise<IdpDto> {
    await this.need();
    return this.admin.getIdp(p.alias);
  }

  @Patch('idps/:alias')
  @Audited('idp.updated')
  @ApiOperation({ operationId: 'updateIdp', summary: 'Change name, enabled flag, `managesUsers` or configuration (the client secret is kept when omitted) (admin.tenant)' })
  @ZodResponse({ status: 200, type: IdpDto })
  @ApiProblem(400, 401, 403, 404, 422)
  async updateIdp(@Param() p: AliasParamDto, @Body() body: UpdateIdpDto): Promise<IdpDto> {
    await this.need();
    return this.admin.updateIdp(p.alias, body);
  }

  @Delete('idps/:alias')
  @HttpCode(204)
  @Audited('idp.deleted')
  @ApiOperation({ operationId: 'deleteIdp', summary: 'Remove an identity provider (admin.tenant). Users that signed in through it keep their accounts' })
  @ApiNoContentResponse({ description: 'Removed' })
  @ApiProblem(401, 403, 404)
  async deleteIdp(@Param() p: AliasParamDto): Promise<void> {
    await this.need();
    await this.admin.deleteIdp(p.alias);
  }

  @Put('idps/:alias/mappers')
  @Audited('idp.mappers_changed')
  @ApiOperation({
    operationId: 'setIdpMappers',
    summary: 'Replace the claim mappers (claim to user attribute) and group mappers (members whose claim matches a regular expression join a workspace group) of a provider (admin.tenant)',
  })
  @ZodResponse({ status: 200, type: IdpDto })
  @ApiProblem(400, 401, 403, 404)
  async setMappers(@Param() p: AliasParamDto, @Body() body: SetMappersDto): Promise<IdpDto> {
    await this.need();
    return this.admin.setMappers(p.alias, body.mappers);
  }

  @Post('idps/:alias/test')
  @HttpCode(200)
  @Audited('idp.tested')
  @ApiOperation({ operationId: 'testIdp', summary: 'Test connection of a saved provider (admin.tenant)' })
  @ZodResponse({ status: 200, type: TestResultDto })
  @ApiProblem(401, 403, 404)
  async testIdp(@Param() p: AliasParamDto): Promise<TestResultDto> {
    await this.need();
    return this.admin.testSaved(p.alias);
  }

  // ---- support access ----

  @Get('support-access')
  @ApiOperation({ operationId: 'listSupportAccess', summary: 'Support-access requests and sessions of this workspace (admin.tenant)' })
  @ZodResponse({ status: 200, type: GrantListDto })
  @ApiProblem(401, 403)
  async grants(): Promise<GrantListDto> {
    await this.need();
    return { items: await this.support.listForTenant(this.ctx.requireTenant().id) };
  }

  @Post('support-access/:gid/approve')
  @HttpCode(200)
  @Audited('support_access.approved')
  @ApiOperation({ operationId: 'approveSupportAccess', summary: 'Approve a request for a time-box (5 minutes to 7 days): the operator may then read the workspace, read-only (admin.tenant)' })
  @ZodResponse({ status: 200, type: GrantDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async approve(@Param() p: GrantParamDto, @Body() body: ApproveDto): Promise<GrantDto> {
    await this.need();
    return this.support.approve(this.ctx.requireTenant().id, p.gid, body.durationMinutes);
  }

  @Post('support-access/:gid/deny')
  @HttpCode(200)
  @Audited('support_access.denied')
  @ApiOperation({ operationId: 'denySupportAccess', summary: 'Deny a request (admin.tenant)' })
  @ZodResponse({ status: 200, type: GrantDto })
  @ApiProblem(401, 403, 404, 409)
  async deny(@Param() p: GrantParamDto): Promise<GrantDto> {
    await this.need();
    return this.support.deny(this.ctx.requireTenant().id, p.gid);
  }

  @Post('support-access/:gid/revoke')
  @HttpCode(200)
  @Audited('support_access.revoked')
  @ApiOperation({ operationId: 'revokeTenantSupportAccess', summary: 'End an approved session early (admin.tenant)' })
  @ZodResponse({ status: 200, type: GrantDto })
  @ApiProblem(401, 403, 404, 409)
  async revoke(@Param() p: GrantParamDto): Promise<GrantDto> {
    await this.need();
    return this.support.revoke(p.gid, { tenantId: this.ctx.requireTenant().id, actor: this.ctx.requirePrincipal().displayName });
  }
}
