import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import {
  PlatformMaintenanceList,
  VolumeStatsList,
  AssignTenantVolumeSchema,
  CreatePlatformVolumeSchema,
  CreateTenantSchema,
  PlatformVolumeListSchema,
  PlatformVolumeSchema,
  TenantVolumeListSchema,
  TenantVolumeParamSchema,
  UpdatePlatformVolumeSchema,
  IdParamSchema,
  MeterResultSchema,
  PlatformAuditPageSchema,
  PlatformMeSchema,
  PlatformPlanListSchema,
  PlatformTenantDetailSchema,
  PlatformTenantListSchema,
  PlatformTenantSchema,
  RequestSupportAccessSchema,
  SuspendTenantSchema,
  SupportGrantListSchema,
  SupportGrantSchema,
  UpdatePlatformTenantSchema,
  UsageHistorySchema,
} from '@dms/contracts';
import { MeteringService, PlatformAuditService, PlatformTenantsService, PlatformVolumesService, QuotaService, RequestContext, SupportAccessService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { PLATFORM_V1 } from '../http/routes.js';

class PlatformMeDto extends createZodDto(PlatformMeSchema) {}
class PlanListDto extends createZodDto(PlatformPlanListSchema) {}
class TenantListDto extends createZodDto(PlatformTenantListSchema, { codec: true }) {}
class TenantDto extends createZodDto(PlatformTenantSchema, { codec: true }) {}
class TenantDetailDto extends createZodDto(PlatformTenantDetailSchema, { codec: true }) {}
class CreateTenantDto extends createZodDto(CreateTenantSchema) {}
class UpdateTenantDto extends createZodDto(UpdatePlatformTenantSchema) {}
class SuspendDto extends createZodDto(SuspendTenantSchema) {}
class IdParamDto extends createZodDto(IdParamSchema) {}
class UsageHistoryDto extends createZodDto(UsageHistorySchema) {}
class MeterResultDto extends createZodDto(MeterResultSchema) {}
class MeterBodyDto extends createZodDto(z.object({ day: z.iso.date().optional() }).meta({ id: 'MeterRequest' })) {}
class AuditPageDto extends createZodDto(PlatformAuditPageSchema, { codec: true }) {}
class AuditQueryDto extends createZodDto(
  z.object({ tenantId: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() }).meta({ id: 'PlatformAuditQuery' }),
) {}
class UsageQueryDto extends createZodDto(z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }).meta({ id: 'UsageHistoryQuery' })) {}
class VolumeListDto extends createZodDto(PlatformVolumeListSchema, { codec: true }) {}
class VolumeStatsDto extends createZodDto(VolumeStatsList) {}
class PlatformMaintenanceDto extends createZodDto(PlatformMaintenanceList) {}
class VolumeDto extends createZodDto(PlatformVolumeSchema, { codec: true }) {}
class CreateVolumeDto extends createZodDto(CreatePlatformVolumeSchema) {}
class UpdateVolumeDto extends createZodDto(UpdatePlatformVolumeSchema) {}
class TenantVolumeListDto extends createZodDto(TenantVolumeListSchema, { codec: true }) {}
class AssignVolumeDto extends createZodDto(AssignTenantVolumeSchema) {}
class TenantVolumeParamDto extends createZodDto(TenantVolumeParamSchema) {}
class RequestSupportDto extends createZodDto(RequestSupportAccessSchema) {}
class GrantDto extends createZodDto(SupportGrantSchema, { codec: true }) {}
class GrantListDto extends createZodDto(SupportGrantListSchema, { codec: true }) {}
class GrantParamDto extends createZodDto(z.object({ gid: z.uuid() }).meta({ id: 'SupportGrantParam' })) {}
class GrantQueryDto extends createZodDto(z.object({ status: z.enum(['requested', 'approved', 'denied', 'revoked', 'expired']).optional() }).meta({ id: 'SupportGrantQuery' })) {}

/**
 * Platform API (T7.01, D-35/D-39): operators of the `platform` realm (role `platform-operator`) on
 * `platform.<base-domain>`. Tenant hosts never serve it (404) and tenant tokens are rejected (401); platform tokens
 * are rejected on tenant routes (except the read-only support-access window, T7.07). Mutating routes write
 * `platform_audit_event` (the services do, in the change's transaction). Never exposes tenant content.
 */
@ApiTags('platform')
@Controller(PLATFORM_V1)
export class PlatformController {
  constructor(
    private readonly ctx: RequestContext,
    private readonly tenants: PlatformTenantsService,
    private readonly quotas: QuotaService,
    private readonly audit: PlatformAuditService,
    private readonly metering: MeteringService,
    private readonly support: SupportAccessService,
    private readonly volumes: PlatformVolumesService,
  ) {}

  @Get('me')
  @ApiOperation({ operationId: 'platformMe', summary: 'The authenticated platform operator' })
  @ZodResponse({ status: 200, type: PlatformMeDto })
  @ApiProblem(401, 403)
  me(): PlatformMeDto {
    const o = this.ctx.operator!;
    return { subject: o.subject, name: o.name, email: o.email, roles: o.roles };
  }

  @Get('plans')
  @ApiOperation({ operationId: 'listPlans', summary: 'Plan definitions (Trial, Standard, Enterprise) with their quotas' })
  @ZodResponse({ status: 200, type: PlanListDto })
  @ApiProblem(401, 403)
  async plans(): Promise<PlanListDto> {
    return { items: await this.quotas.plans() };
  }

  @Get('tenants')
  @ApiOperation({ operationId: 'listPlatformTenants', summary: 'Tenants with status, domain, plan and storage used' })
  @ZodResponse({ status: 200, type: TenantListDto })
  @ApiProblem(401, 403)
  async list(): Promise<TenantListDto> {
    return { items: await this.tenants.list() };
  }

  @Post('tenants')
  @HttpCode(202)
  @Audited('tenant.created')
  @ApiOperation({
    operationId: 'createPlatformTenant',
    summary:
      'Create a tenant: 202 with status `provisioning`; a background job creates the realm, seeds the workspace and invites the first admin, then the status becomes `active` (or `failed`). 409 when the slug exists',
  })
  @ZodResponse({ status: 202, type: TenantDto })
  @ApiProblem(400, 401, 403, 409)
  create(@Body() body: CreateTenantDto): Promise<TenantDto> {
    return this.tenants.create(body);
  }

  @Get('tenants/:id')
  @ApiOperation({ operationId: 'getPlatformTenant', summary: 'Tenant detail: status, provisioning progress, effective quota and overrides, usage against quota' })
  @ZodResponse({ status: 200, type: TenantDetailDto })
  @ApiProblem(401, 403, 404)
  detail(@Param() p: IdParamDto): Promise<TenantDetailDto> {
    return this.tenants.detail(p.id);
  }

  @Patch('tenants/:id')
  @Audited('tenant.updated')
  @ApiOperation({ operationId: 'updatePlatformTenant', summary: 'Change name, plan or per-tenant quota overrides' })
  @ZodResponse({ status: 200, type: TenantDetailDto })
  @ApiProblem(400, 401, 403, 404, 409)
  update(@Param() p: IdParamDto, @Body() body: UpdateTenantDto): Promise<TenantDetailDto> {
    return this.tenants.update(p.id, body);
  }

  @Post('tenants/:id/suspend')
  @HttpCode(200)
  @Audited('tenant.suspended')
  @ApiOperation({
    operationId: 'suspendPlatformTenant',
    summary: 'Suspend: sessions are revoked, the tenant API answers 403 TENANT_SUSPENDED, background jobs are deferred. Data is untouched',
  })
  @ZodResponse({ status: 200, type: TenantDto })
  @ApiProblem(400, 401, 403, 404, 409)
  suspend(@Param() p: IdParamDto, @Body() body: SuspendDto): Promise<TenantDto> {
    return this.tenants.suspend(p.id, body.reason);
  }

  @Post('tenants/:id/reactivate')
  @HttpCode(200)
  @Audited('tenant.reactivated')
  @ApiOperation({ operationId: 'reactivatePlatformTenant', summary: 'Reactivate a suspended tenant' })
  @ZodResponse({ status: 200, type: TenantDto })
  @ApiProblem(401, 403, 404, 409)
  reactivate(@Param() p: IdParamDto): Promise<TenantDto> {
    return this.tenants.reactivate(p.id);
  }

  @Post('tenants/:id/retry-provisioning')
  @HttpCode(202)
  @Audited('tenant.provisioning_retried')
  @ApiOperation({ operationId: 'retryPlatformTenantProvisioning', summary: 'Re-run the provisioning of a `failed` tenant (completed steps are skipped)' })
  @ZodResponse({ status: 202, type: TenantDto })
  @ApiProblem(401, 403, 404, 409)
  retry(@Param() p: IdParamDto): Promise<TenantDto> {
    return this.tenants.retryProvisioning(p.id);
  }

  @Get('tenants/:id/usage')
  @ApiOperation({ operationId: 'getPlatformTenantUsage', summary: 'Daily usage history (metering job), oldest first' })
  @ZodResponse({ status: 200, type: UsageHistoryDto })
  @ApiProblem(401, 403, 404)
  async usage(@Param() p: IdParamDto, @Query() q: UsageQueryDto): Promise<UsageHistoryDto> {
    return { items: await this.tenants.usageHistory(p.id, q.days) };
  }

  @Post('usage/meter')
  @HttpCode(200)
  @Audited('usage.metered')
  @ApiOperation({
    operationId: 'meterPlatformUsage',
    summary: 'Run the usage metering now (also scheduled daily): fills tenant_usage_daily and sends the signed tenant.usage_reported webhooks',
  })
  @ZodResponse({ status: 200, type: MeterResultDto })
  @ApiProblem(401, 403)
  meter(@Body() body: MeterBodyDto): Promise<MeterResultDto> {
    return this.metering.meterAll(body.day);
  }

  @Get('audit')
  @ApiOperation({ operationId: 'listPlatformAudit', summary: 'Platform audit events, newest first (`before` = last id of the previous page)' })
  @ZodResponse({ status: 200, type: AuditPageDto })
  @ApiProblem(401, 403)
  async auditLog(@Query() q: AuditQueryDto): Promise<AuditPageDto> {
    const rows = await this.audit.list({ limit: q.limit, ...(q.tenantId ? { tenantId: q.tenantId } : {}), ...(q.before ? { beforeId: q.before } : {}) });
    return { items: rows.map((r) => ({ ...r, occurredAt: r.occurredAt.toISOString() })) };
  }

  // ---- storage volumes (T7.22) ----

  @Get('volumes')
  @ApiOperation({ operationId: 'listPlatformVolumes', summary: 'Storage volumes with the number of tenants mapped to each' })
  @ZodResponse({ status: 200, type: VolumeListDto })
  @ApiProblem(401, 403)
  async volumeList(): Promise<VolumeListDto> {
    return { items: await this.volumes.list() };
  }

  @Post('volumes')
  @Audited('volume.created')
  @ApiOperation({ operationId: 'createPlatformVolume', summary: 'Register a volume (bucket and optional prefix; the bucket must exist). `isDefault` replaces the default of its role' })
  @ZodResponse({ status: 201, type: VolumeDto })
  @ApiProblem(400, 401, 403, 409)
  createVolume(@Body() body: CreateVolumeDto): Promise<VolumeDto> {
    return this.volumes.create(body);
  }

  @Get('volumes/stats')
  @ApiOperation({
    operationId: 'getPlatformVolumeStats',
    summary: 'Capacity, used bytes and object count per volume, with the split per tenant (T10.24; operators only)',
  })
  @ZodResponse({ status: 200, type: VolumeStatsDto })
  @ApiProblem(401, 403)
  volumeStats(): Promise<VolumeStatsDto> {
    return this.volumes.stats();
  }

  @Get('maintenance')
  @ApiOperation({ operationId: 'getPlatformMaintenance', summary: 'Last blob GC and scrub run of every tenant (T10.25)' })
  @ZodResponse({ status: 200, type: PlatformMaintenanceDto })
  @ApiProblem(401, 403)
  maintenance(): Promise<PlatformMaintenanceDto> {
    return this.volumes.maintenance();
  }

  @Patch('volumes/:id')
  @Audited('volume.status_changed')
  @ApiOperation({ operationId: 'updatePlatformVolume', summary: 'Change a volume status (active, read_only, draining, retired) and/or its capacity in bytes' })
  @ZodResponse({ status: 200, type: VolumeDto })
  @ApiProblem(400, 401, 403, 404, 409)
  updateVolume(@Param() p: IdParamDto, @Body() body: UpdateVolumeDto): Promise<VolumeDto> {
    return this.volumes.update(p.id, body);
  }

  @Get('tenants/:id/volumes')
  @ApiOperation({ operationId: 'listPlatformTenantVolumes', summary: 'Volumes assigned to a tenant (a role without mapping uses the default volume)' })
  @ZodResponse({ status: 200, type: TenantVolumeListDto })
  @ApiProblem(401, 403, 404)
  async tenantVolumes(@Param() p: IdParamDto): Promise<TenantVolumeListDto> {
    return { items: await this.volumes.tenantVolumes(p.id) };
  }

  @Put('tenants/:id/volumes/:role')
  @Audited('tenant.volume_assigned')
  @ApiOperation({ operationId: 'assignPlatformTenantVolume', summary: 'Assign a volume to a tenant for a role: new objects go there, existing ones stay' })
  @ZodResponse({ status: 200, type: TenantVolumeListDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async assignVolume(@Param() p: TenantVolumeParamDto, @Body() body: AssignVolumeDto): Promise<TenantVolumeListDto> {
    return { items: await this.volumes.assign(p.id, p.role, body.volumeId) };
  }

  @Delete('tenants/:id/volumes/:role')
  @Audited('tenant.volume_unassigned')
  @ApiOperation({ operationId: 'unassignPlatformTenantVolume', summary: 'Remove the mapping: the tenant uses the default volume of the role again' })
  @ZodResponse({ status: 200, type: TenantVolumeListDto })
  @ApiProblem(401, 403, 404)
  async unassignVolume(@Param() p: TenantVolumeParamDto): Promise<TenantVolumeListDto> {
    return { items: await this.volumes.unassign(p.id, p.role) };
  }

  // ---- support access (T7.07) ----

  @Get('support-grants')
  @ApiOperation({ operationId: 'listSupportGrants', summary: 'Support-access grants of all tenants, newest first' })
  @ZodResponse({ status: 200, type: GrantListDto })
  @ApiProblem(401, 403)
  async grants(@Query() q: GrantQueryDto): Promise<GrantListDto> {
    return { items: await this.support.listAll(q.status) };
  }

  @Post('tenants/:id/support-grants')
  @Audited('support_access.requested')
  @ApiOperation({
    operationId: 'requestSupportAccess',
    summary: 'Ask a tenant admin for read-only access to the workspace (reason required). Usable once approved, until the time-box ends',
  })
  @ZodResponse({ status: 201, type: GrantDto })
  @ApiProblem(400, 401, 403, 404, 409)
  request(@Param() p: IdParamDto, @Body() body: RequestSupportDto): Promise<GrantDto> {
    return this.support.request(this.ctx.operator!, p.id, body.reason);
  }

  @Post('support-grants/:gid/revoke')
  @HttpCode(200)
  @Audited('support_access.revoked')
  @ApiOperation({ operationId: 'revokeSupportAccess', summary: 'End a support-access session or withdraw a request' })
  @ZodResponse({ status: 200, type: GrantDto })
  @ApiProblem(401, 403, 404, 409)
  revoke(@Param() p: GrantParamDto): Promise<GrantDto> {
    return this.support.revoke(p.gid, { actor: this.ctx.operator!.name });
  }
}
