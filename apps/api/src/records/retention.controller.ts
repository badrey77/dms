import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  AssignRetentionResultSchema,
  AssignRetentionSchema,
  CreateRetentionScheduleSchema,
  ListRetentionSchedulesQuerySchema,
  RetentionAssignmentListSchema,
  RetentionAssignmentParamSchema,
  RetentionImpactSchema,
  RetentionScheduleIdParamSchema,
  RetentionSchedulePageSchema,
  RetentionScheduleSchema,
  UpdateRetentionScheduleSchema,
  toETag,
} from '@dms/contracts';
import { RetentionService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ListQueryDto extends createZodDto(ListRetentionSchedulesQuerySchema) {}
class SchedulePageDto extends createZodDto(RetentionSchedulePageSchema) {}
class ScheduleDto extends createZodDto(RetentionScheduleSchema) {}
class CreateScheduleDto extends createZodDto(CreateRetentionScheduleSchema) {}
class UpdateScheduleDto extends createZodDto(UpdateRetentionScheduleSchema) {}
class IdParamDto extends createZodDto(RetentionScheduleIdParamSchema) {}
class AssignDto extends createZodDto(AssignRetentionSchema) {}
class AssignResultDto extends createZodDto(AssignRetentionResultSchema) {}
class AssignmentListDto extends createZodDto(RetentionAssignmentListSchema) {}
class AssignmentParamDto extends createZodDto(RetentionAssignmentParamSchema) {}
class ImpactDto extends createZodDto(RetentionImpactSchema) {}

const IF_MATCH = { name: 'If-Match', required: true, description: 'ETag of the schedule, W/"<rowVersion>"' };

/**
 * Retention schedules and their assignments (T14.01, D-25). Every route needs `records.manage`; assigning to one document
 * also needs the `manageRecords` right on it. Resolution order: document > nearest folder > template.
 */
@ApiTags('records')
@Controller(`${API_V1}/retention-schedules`)
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Get()
  @ApiOperation({ operationId: 'listRetentionSchedules', summary: 'Retention schedules by code (records.manage), with their assignment counts' })
  @ZodResponse({ status: 200, type: SchedulePageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListQueryDto): Promise<SchedulePageDto> {
    return this.retention.list(q);
  }

  @Post()
  @Audited('retention_schedule.created')
  @ApiOperation({ operationId: 'createRetentionSchedule', summary: 'Create a schedule: code (unique, e.g. INV-7Y), trigger created|filed|declared|event, ISO 8601 period (years/months/days), action destroy|review|transfer, approvalRequired' })
  @ZodResponse({ status: 201, type: ScheduleDto })
  @ApiProblem(400, 401, 403, 409)
  async create(@Body() body: CreateScheduleDto, @Res({ passthrough: true }) res: Response): Promise<ScheduleDto> {
    const r = await this.retention.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/retention-schedules/${r.item.id}`);
    return r.item;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getRetentionSchedule', summary: 'One schedule (records.manage)' })
  @ZodResponse({ status: 200, type: ScheduleDto })
  @ApiProblem(401, 403, 404)
  async get(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<ScheduleDto> {
    const r = await this.retention.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Patch(':id')
  @Audited('retention_schedule.updated')
  @ApiOperation({ operationId: 'updateRetentionSchedule', summary: 'Change name, description, trigger, period, action or approvalRequired (If-Match). A trigger or period change recomputes the due dates of every document on the schedule' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: ScheduleDto })
  @ApiProblem(400, 401, 403, 404, 412, 428)
  async update(@Param() p: IdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: UpdateScheduleDto, @Res({ passthrough: true }) res: Response): Promise<ScheduleDto> {
    const r = await this.retention.update(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Delete(':id')
  @HttpCode(204)
  @Audited('retention_schedule.deleted')
  @ApiOperation({ operationId: 'deleteRetentionSchedule', summary: 'Delete a schedule that has no assignment (409 CONFLICT with the assignment counts otherwise)' })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiProblem(401, 403, 404, 409)
  async remove(@Param() p: IdParamDto): Promise<void> {
    await this.retention.remove(p.id);
  }

  @Get(':id/assignments')
  @ApiOperation({ operationId: 'listRetentionAssignments', summary: 'Where the schedule is assigned: templates, folders and documents' })
  @ZodResponse({ status: 200, type: AssignmentListDto })
  @ApiProblem(401, 403, 404)
  assignments(@Param() p: IdParamDto): Promise<AssignmentListDto> {
    return this.retention.assignments(p.id);
  }

  @Post(':id/assignments')
  @Audited('retention_schedule.assigned')
  @ApiOperation({
    operationId: 'assignRetentionSchedule',
    summary: 'Assign the schedule to a template, a folder (inherited by its subtree) or a document, replacing that target\'s current schedule. Recomputes the affected documents (inline up to 2000, else queued: recomputeQueued)',
  })
  @ZodResponse({ status: 201, type: AssignResultDto })
  @ApiProblem(400, 401, 403, 404, 422)
  assign(@Param() p: IdParamDto, @Body() body: AssignDto): Promise<AssignResultDto> {
    return this.retention.assign(p.id, body);
  }

  @Delete(':id/assignments/:targetType/:targetId')
  @HttpCode(204)
  @Audited('retention_schedule.unassigned')
  @ApiOperation({ operationId: 'unassignRetentionSchedule', summary: 'Remove an assignment; the affected documents are recomputed (they may fall back to a folder or template schedule)' })
  @ApiResponse({ status: 204, description: 'Unassigned' })
  @ApiProblem(400, 401, 403, 404)
  async unassign(@Param() p: AssignmentParamDto): Promise<void> {
    await this.retention.unassign(p.id, p.targetType, p.targetId);
  }

  @Post(':id/impact')
  @HttpCode(200)
  @Audited('retention_schedule.impact_previewed', { by: 'interceptor' })
  @ApiOperation({
    operationId: 'previewRetentionImpact',
    summary: 'Dry run of an assignment: documents in scope, how many would get this schedule (affected), how many change schedule, how many keep a nearer assignment (overridden), and a sample of 10. Nothing is written',
  })
  @ZodResponse({ status: 200, type: ImpactDto })
  @ApiProblem(400, 401, 403, 404)
  impact(@Param() p: IdParamDto, @Body() body: AssignDto): Promise<ImpactDto> {
    return this.retention.impact(p.id, body);
  }
}
