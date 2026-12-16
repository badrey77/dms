import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { CreateOperationSchema, OperationAcceptedSchema, OperationIdParamSchema, OperationSchema } from '@dms/contracts';
import { OperationsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class CreateOperationDto extends createZodDto(CreateOperationSchema) {}
class OperationAcceptedDto extends createZodDto(OperationAcceptedSchema) {}
class OperationDto extends createZodDto(OperationSchema, { codec: true }) {}
class OperationIdParamDto extends createZodDto(OperationIdParamSchema) {}

/** Bulk move and trash (T6.03): a job runs the single-document rules for each item. */
@ApiTags('operations')
@Controller(`${API_V1}/operations`)
export class OperationsController {
  constructor(private readonly operations: OperationsService) {}

  @Post()
  @HttpCode(202)
  @Audited('operation.created')
  @ApiOperation({
    operationId: 'createOperation',
    summary:
      'Queue a bulk move (documentIds + targetFolderId) or trash (documentIds); up to 500 documents. 202 with the operation id; each item then follows the single-document rules (rights, locks, legal hold)',
  })
  @ZodResponse({ status: 202, type: OperationAcceptedDto })
  @ApiProblem(400, 401, 403, 404, 503)
  async create(@Body() body: CreateOperationDto, @Res({ passthrough: true }) res: Response): Promise<OperationAcceptedDto> {
    const r = await this.operations.create(body);
    res.setHeader('Location', `/${API_V1}/operations/${r.id}`);
    return r;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getOperation', summary: 'Status, counts and per-item results of an operation. Only the requester can read it (404 otherwise)' })
  @ZodResponse({ status: 200, type: OperationDto })
  @ApiProblem(400, 401, 404)
  get(@Param() p: OperationIdParamDto): Promise<OperationDto> {
    return this.operations.get(p.id);
  }
}
