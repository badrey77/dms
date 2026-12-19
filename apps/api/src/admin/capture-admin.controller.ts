import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiAcceptedResponse, ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CaptureSource,
  CaptureSourceIdParam,
  CaptureSourceList,
  CreateCaptureSource,
  MaintenanceKindParam,
  MaintenanceRunList,
  UpdateCaptureSource,
} from '@dms/contracts';
import { CaptureSourcesService, MaintenanceAdminService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class CaptureSourceDto extends createZodDto(CaptureSource, { codec: true }) {}
class CaptureSourceListDto extends createZodDto(CaptureSourceList, { codec: true }) {}
class CreateCaptureSourceDto extends createZodDto(CreateCaptureSource) {}
class UpdateCaptureSourceDto extends createZodDto(UpdateCaptureSource) {}
class CaptureSourceIdParamDto extends createZodDto(CaptureSourceIdParam) {}
class MaintenanceRunListDto extends createZodDto(MaintenanceRunList, { codec: true }) {}
class MaintenanceKindParamDto extends createZodDto(MaintenanceKindParam) {}

/**
 * Capture sources (T10.21-T10.23): watched folders, S3 inbox prefixes and mailboxes of the workspace. `admin.pipeline` or
 * `ingest.admin` (403 PERMISSION_REQUIRED otherwise). Secrets are write-only.
 */
@ApiTags('admin')
@Controller(`${API_V1}/capture-sources`)
export class CaptureSourcesController {
  constructor(private readonly sources: CaptureSourcesService) {}

  @Get()
  @ApiOperation({ operationId: 'listCaptureSources', summary: 'Capture sources with last poll time, status, error and counts' })
  @ZodResponse({ status: 200, type: CaptureSourceListDto })
  @ApiProblem(401, 403)
  async list(): Promise<CaptureSourceListDto> {
    return { items: await this.sources.list() };
  }

  @Post()
  @Audited('capture_source.created', { by: 'service' })
  @ApiOperation({ operationId: 'createCaptureSource', summary: 'Create a watched folder, S3 inbox or mailbox source' })
  @ZodResponse({ status: 201, type: CaptureSourceDto })
  @ApiProblem(400, 401, 403, 409)
  create(@Body() body: CreateCaptureSourceDto): Promise<CaptureSourceDto> {
    return this.sources.create(body);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getCaptureSource', summary: 'A capture source' })
  @ZodResponse({ status: 200, type: CaptureSourceDto })
  @ApiProblem(400, 401, 403, 404)
  get(@Param() p: CaptureSourceIdParamDto): Promise<CaptureSourceDto> {
    return this.sources.get(p.id);
  }

  @Patch(':id')
  @Audited('capture_source.updated', { by: 'service' })
  @ApiOperation({ operationId: 'updateCaptureSource', summary: 'Change a capture source (the kind is fixed; `secret: null` removes the stored secret)' })
  @ZodResponse({ status: 200, type: CaptureSourceDto })
  @ApiProblem(400, 401, 403, 404, 409)
  update(@Param() p: CaptureSourceIdParamDto, @Body() body: UpdateCaptureSourceDto): Promise<CaptureSourceDto> {
    return this.sources.update(p.id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @Audited('capture_source.deleted', { by: 'service' })
  @ApiOperation({ operationId: 'deleteCaptureSource', summary: 'Delete a capture source (documents it already ingested stay)' })
  @ApiNoContentResponse({ description: 'Deleted' })
  @ApiProblem(401, 403, 404)
  async remove(@Param() p: CaptureSourceIdParamDto): Promise<void> {
    await this.sources.remove(p.id);
  }

  @Post(':id/poll')
  @HttpCode(202)
  @Audited('capture_source.polled', { by: 'service' })
  @ApiOperation({ operationId: 'pollCaptureSource', summary: 'Ask the worker to poll this source now' })
  @ZodResponse({ status: 202, type: CaptureSourceDto })
  @ApiProblem(401, 403, 404)
  poll(@Param() p: CaptureSourceIdParamDto): Promise<CaptureSourceDto> {
    return this.sources.pollNow(p.id);
  }
}

/** Blob GC and scrub runs of the workspace (T10.25). */
@ApiTags('admin')
@Controller(`${API_V1}/admin/maintenance`)
export class MaintenanceController {
  constructor(private readonly maintenance: MaintenanceAdminService) {}

  @Get()
  @ApiOperation({ operationId: 'listMaintenanceRuns', summary: 'Latest blob GC and scrub runs of the workspace, newest first (admin.pipeline)' })
  @ZodResponse({ status: 200, type: MaintenanceRunListDto })
  @ApiProblem(401, 403)
  async list(): Promise<MaintenanceRunListDto> {
    return { items: await this.maintenance.list() };
  }

  @Post(':kind/run')
  @HttpCode(202)
  @Audited('maintenance.run_requested', { by: 'service' })
  @ApiOperation({ operationId: 'runMaintenance', summary: 'Queue a GC or scrub run now (the worker also runs both on a schedule)' })
  @ApiAcceptedResponse({ description: 'Queued' })
  @ApiProblem(400, 401, 403)
  async run(@Param() p: MaintenanceKindParamDto): Promise<void> {
    await this.maintenance.trigger(p.kind);
  }
}
