import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { CancelWorkflowRequest, DocumentIdParam, StartWorkflowRequest, WorkflowIdParam, WorkflowInstance, WorkflowInstanceList, toETag } from '@dms/contracts';
import { WorkflowService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DocumentIdParamDto extends createZodDto(DocumentIdParam) {}
class WorkflowIdParamDto extends createZodDto(WorkflowIdParam) {}
class WorkflowInstanceDto extends createZodDto(WorkflowInstance) {}
class WorkflowInstanceListDto extends createZodDto(WorkflowInstanceList) {}
class StartWorkflowRequestDto extends createZodDto(StartWorkflowRequest) {}
class CancelWorkflowRequestDto extends createZodDto(CancelWorkflowRequest) {}

/** Workflow runs on a document (T12.03): history for readers, start and cancel with `START_WORKFLOW`. */
@ApiTags('workflow')
@Controller(API_V1)
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowService) {}

  @Get('documents/:id/workflows')
  @ApiOperation({ operationId: 'listDocumentWorkflows', summary: 'The workflow runs of a document, newest first, each with its tasks and history (READ)' })
  @ZodResponse({ status: 200, type: WorkflowInstanceListDto })
  @ApiProblem(401, 404)
  list(@Param() p: DocumentIdParamDto): Promise<WorkflowInstanceListDto> {
    return this.workflows.listForDocument(p.id);
  }

  @Post('documents/:id/workflows')
  @Audited('workflow.started')
  @ApiOperation({
    operationId: 'startDocumentWorkflow',
    summary: 'Start an enabled workflow on a filed or active document (START_WORKFLOW). The document becomes `in_workflow`. 409 WORKFLOW_RUNNING, 422 WORKFLOW_NOT_STARTABLE / WORKFLOW_DEFINITION_DISABLED / WORKFLOW_ASSIGNEE_UNRESOLVED',
  })
  @ZodResponse({ status: 201, type: WorkflowInstanceDto })
  @ApiProblem(400, 401, 403, 404, 409, 422)
  async start(@Param() p: DocumentIdParamDto, @Body() body: StartWorkflowRequestDto, @Res({ passthrough: true }) res: Response): Promise<WorkflowInstanceDto> {
    const r = await this.workflows.start(p.id, body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/documents/${p.id}/workflows`);
    return r.item;
  }

  @Post('workflows/:id/cancel')
  @HttpCode(200)
  @Audited('workflow.cancelled')
  @ApiOperation({ operationId: 'cancelWorkflow', summary: 'Cancel a running workflow (START_WORKFLOW on the document, or admin.workflows): open tasks are cancelled and the document returns to `filed`' })
  @ZodResponse({ status: 200, type: WorkflowInstanceDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async cancel(@Param() p: WorkflowIdParamDto, @Body() body: CancelWorkflowRequestDto, @Res({ passthrough: true }) res: Response): Promise<WorkflowInstanceDto> {
    const r = await this.workflows.cancel(p.id, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }
}
