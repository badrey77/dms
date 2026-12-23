import { Body, Controller, Get, Headers, HttpCode, Param, Post, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { DeclareRecordBodySchema, DocumentIdParamSchema, DocumentRecordsSchema, DocumentSchema, toETag } from '@dms/contracts';
import { RecordsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DocumentIdParamDto extends createZodDto(DocumentIdParamSchema) {}
class DocumentRecordsDto extends createZodDto(DocumentRecordsSchema) {}
class DocumentDto extends createZodDto(DocumentSchema, { codec: true }) {}
/** The body is optional. */
class DeclareRecordDto extends createZodDto(DeclareRecordBodySchema) {}

/** The Records tab of a document (T14.02, T14.03). */
@ApiTags('records')
@Controller(`${API_V1}/documents`)
export class DocumentRecordsController {
  constructor(private readonly records: RecordsService) {}

  @Get(':id/records')
  @ApiOperation({ operationId: 'getDocumentRecords', summary: 'Records tab: effective retention schedule and where it comes from, start and due dates, record state, active holds, per-action guards, and whether the caller can declare / assign' })
  @ZodResponse({ status: 200, type: DocumentRecordsDto })
  @ApiProblem(401, 404)
  info(@Param() p: DocumentIdParamDto): Promise<DocumentRecordsDto> {
    return this.records.info(p.id);
  }

  @Post(':id/declare-record')
  @HttpCode(200)
  @Audited('document.record_declared')
  @ApiOperation({
    operationId: 'declareRecord',
    summary: 'Declare the document a record (manageRecords): status active -> retained. Content and metadata are frozen (409 RECORD_FROZEN on check-out, check-in, new version, restore version, edit, rename, move, tags, links, redaction, delete). There is no undeclare. Idempotent',
  })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the document, W/"<rowVersion>"; checked when sent' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async declare(@Param() p: DocumentIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: DeclareRecordDto, @Res({ passthrough: true }) res: Response): Promise<DocumentDto> {
    const r = await this.records.declare(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.document;
  }
}
