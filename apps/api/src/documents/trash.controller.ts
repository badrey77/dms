import { Body, Controller, HttpCode, Post, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { EmptyTrashSchema, OperationAcceptedSchema } from '@dms/contracts';
import { OperationsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class EmptyTrashDto extends createZodDto(EmptyTrashSchema) {}
class OperationAcceptedDto extends createZodDto(OperationAcceptedSchema) {}

/** The tenant's trash as a whole. */
@ApiTags('documents')
@Controller(`${API_V1}/trash`)
export class TrashController {
  constructor(private readonly operations: OperationsService) {}

  @Post('purge')
  @HttpCode(202)
  @Audited('operation.created')
  @ApiOperation({
    operationId: 'emptyTrash',
    summary:
      'Permanently delete the trash of the whole tenant (documents.purge); cannot be undone. confirm must be "EMPTY TRASH". 202 with an operation id (GET /operations/{id}); records and documents under legal hold fail item by item and stay',
  })
  @ZodResponse({ status: 202, type: OperationAcceptedDto })
  @ApiProblem(400, 401, 403, 422, 503)
  async empty(@Body() body: EmptyTrashDto, @Res({ passthrough: true }) res: Response): Promise<OperationAcceptedDto> {
    const r = await this.operations.createPurge(body);
    res.setHeader('Location', `/${API_V1}/operations/${r.id}`);
    return r;
  }
}
