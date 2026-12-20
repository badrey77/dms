import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateWorkflowDefRequest,
  ListWorkflowDefsQuery,
  ValidateWorkflowDefRequest,
  WorkflowDef,
  WorkflowDefIdParam,
  WorkflowDefPage,
  WorkflowDefValidation,
  toETag,
} from '@dms/contracts';
import { WorkflowDefsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListWorkflowDefsQueryDto extends createZodDto(ListWorkflowDefsQuery) {}
class WorkflowDefPageDto extends createZodDto(WorkflowDefPage) {}
class WorkflowDefDto extends createZodDto(WorkflowDef) {}
class CreateWorkflowDefRequestDto extends createZodDto(CreateWorkflowDefRequest) {}
class ValidateWorkflowDefRequestDto extends createZodDto(ValidateWorkflowDefRequest) {}
class WorkflowDefValidationDto extends createZodDto(WorkflowDefValidation) {}
class WorkflowDefIdParamDto extends createZodDto(WorkflowDefIdParam) {}

const IF_MATCH = { name: 'If-Match', required: false, description: 'ETag of the definition, W/"<rowVersion>"; checked when sent' };

/**
 * Workflow definitions (T12.02, D-24). Versions are immutable: POST of an existing key adds the next version. Only `enabled` changes
 * (one enabled version per key). Writes and `GET /{id}` need `admin.workflows`; the list is open to signed-in users (enabled versions only).
 */
@ApiTags('workflow')
@Controller(`${API_V1}/workflow-defs`)
export class WorkflowDefsController {
  constructor(private readonly defs: WorkflowDefsService) {}

  @Get()
  @ApiOperation({
    operationId: 'listWorkflowDefs',
    summary: 'Workflow definitions: the latest version of each key (`versions=all` for every version; admins also see disabled ones). Signed-in users see enabled definitions only (the start dialog)',
  })
  @ZodResponse({ status: 200, type: WorkflowDefPageDto })
  @ApiProblem(400, 401)
  list(@Query() q: ListWorkflowDefsQueryDto): Promise<WorkflowDefPageDto> {
    return this.defs.list(q);
  }

  @Post('validate')
  @HttpCode(200)
  @Audited('workflow_def.validated', { by: 'interceptor' })
  @ApiOperation({ operationId: 'validateWorkflowDef', summary: 'Dry-run a definition (admin.workflows): schema, graph and references. Nothing is stored' })
  @ZodResponse({ status: 200, type: WorkflowDefValidationDto })
  @ApiProblem(400, 401, 403)
  validate(@Body() body: ValidateWorkflowDefRequestDto): Promise<WorkflowDefValidationDto> {
    return this.defs.validate(body.definition);
  }

  @Post()
  @Audited('workflow_def.created')
  @ApiOperation({
    operationId: 'createWorkflowDef',
    summary: 'Publish a definition (admin.workflows): the next immutable version of its key, enabled by default (the previously enabled version is disabled; running instances keep theirs). 400 VALIDATION_FAILED with `errors[]` {path, message}',
  })
  @ZodResponse({ status: 201, type: WorkflowDefDto })
  @ApiProblem(400, 401, 403)
  async create(@Body() body: CreateWorkflowDefRequestDto, @Res({ passthrough: true }) res: Response): Promise<WorkflowDefDto> {
    const r = await this.defs.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/workflow-defs/${r.item.id}`);
    return r.item;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getWorkflowDef', summary: 'One version with its definition and the number of running instances (admin.workflows)' })
  @ZodResponse({ status: 200, type: WorkflowDefDto })
  @ApiProblem(401, 403, 404)
  async get(@Param() p: WorkflowDefIdParamDto, @Res({ passthrough: true }) res: Response): Promise<WorkflowDefDto> {
    const r = await this.defs.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Post(':id/enable')
  @HttpCode(200)
  @Audited('workflow_def.enabled')
  @ApiOperation({ operationId: 'enableWorkflowDef', summary: 'Enable this version; the other enabled version of the key is disabled (admin.workflows)' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: WorkflowDefDto })
  @ApiProblem(401, 403, 404, 412)
  async enable(@Param() p: WorkflowDefIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<WorkflowDefDto> {
    const r = await this.defs.setEnabled(p.id, true, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Post(':id/disable')
  @HttpCode(200)
  @Audited('workflow_def.disabled')
  @ApiOperation({ operationId: 'disableWorkflowDef', summary: 'Disable this version: no auto-start and no manual start; running instances continue (admin.workflows)' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: WorkflowDefDto })
  @ApiProblem(401, 403, 404, 412)
  async disable(@Param() p: WorkflowDefIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<WorkflowDefDto> {
    const r = await this.defs.setEnabled(p.id, false, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }
}
