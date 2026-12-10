import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ActivityPageSchema,
  ActivityQuerySchema,
  CheckinAcceptedSchema,
  CheckinSchema,
  DocumentIdParamSchema,
  DocumentLockSchema,
  DocumentSchema,
  DocumentVersionParamSchema,
  DocumentVersionSchema,
  DocumentVersionsPageSchema,
  UpdateDocumentSchema,
} from '@dms/contracts';
import { AppError } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class DocumentDto extends createZodDto(DocumentSchema, { codec: true }) {}
class DocumentLockDto extends createZodDto(DocumentLockSchema, { codec: true }) {}
class DocumentVersionDto extends createZodDto(DocumentVersionSchema, { codec: true }) {}
class DocumentVersionsPageDto extends createZodDto(DocumentVersionsPageSchema, { codec: true }) {}
class ActivityPageDto extends createZodDto(ActivityPageSchema, { codec: true }) {}
class ActivityQueryDto extends createZodDto(ActivityQuerySchema) {}
class CheckinDto extends createZodDto(CheckinSchema) {}
class CheckinAcceptedDto extends createZodDto(CheckinAcceptedSchema, { codec: true }) {}
class UpdateDocumentDto extends createZodDto(UpdateDocumentSchema) {}
class DocumentIdParamDto extends createZodDto(DocumentIdParamSchema) {}
class DocumentVersionParamDto extends createZodDto(DocumentVersionParamSchema) {}

const todo = (what: string, step: string) => new AppError('NOT_IMPLEMENTED', `${what} arrives in Phase 1 (${step})`);

/** Phase 1 CORE document endpoints as 501 stubs (T0.11, D-12) so the UI can build on generated mocks. */
@ApiTags('documents')
@Controller(`${API_V1}/documents`)
export class DocumentsController {
  @Get(':id')
  @ApiOperation({ operationId: 'getDocument', summary: 'A document with rights, lock, status, processingStage and current version (T1.07)' })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(401, 404, 501)
  get(@Param() _p: DocumentIdParamDto): Promise<DocumentDto> {
    throw todo('GET /documents/{id}', 'T1.07');
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'renameDocument', summary: 'Rename a document (If-Match) (T1.07)' })
  @ApiHeader({ name: 'If-Match', required: true })
  @ZodResponse({ status: 200, type: DocumentDto })
  @ApiProblem(400, 401, 404, 409, 412, 428, 501)
  update(@Param() _p: DocumentIdParamDto, @Headers('if-match') _ifMatch: string | undefined, @Body() _b: UpdateDocumentDto): Promise<DocumentDto> {
    throw todo('PATCH /documents/{id}', 'T1.07');
  }

  @Post(':id/checkout')
  @HttpCode(200)
  @ApiOperation({ operationId: 'checkoutDocument', summary: 'Check out (lock) a document; 409 DOCUMENT_LOCKED with the holder (T1.09)' })
  @ZodResponse({ status: 200, type: DocumentLockDto })
  @ApiProblem(401, 404, 409, 501)
  checkout(@Param() _p: DocumentIdParamDto): Promise<DocumentLockDto> {
    throw todo('POST /documents/{id}/checkout', 'T1.09');
  }

  @Delete(':id/checkout')
  @HttpCode(204)
  @ApiOperation({ operationId: 'cancelCheckout', summary: 'Cancel a checkout (T1.09)' })
  @ApiProblem(401, 404, 409, 501)
  cancelCheckout(@Param() _p: DocumentIdParamDto): Promise<void> {
    throw todo('DELETE /documents/{id}/checkout', 'T1.09');
  }

  @Post(':id/checkin')
  @HttpCode(202)
  @ApiOperation({ operationId: 'checkinDocument', summary: 'Check in: with uploadId → 202 + Location of the new_version ingest job; without → 200 unlock (T1.09)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiHeader({ name: 'If-Match', required: true })
  @ZodResponse({ status: 202, type: CheckinAcceptedDto })
  @ApiProblem(400, 401, 404, 409, 412, 428, 501)
  checkin(@Param() _p: DocumentIdParamDto, @Body() _b: CheckinDto): Promise<CheckinAcceptedDto> {
    throw todo('POST /documents/{id}/checkin', 'T1.09');
  }

  @Get(':id/versions')
  @ApiOperation({ operationId: 'listDocumentVersions', summary: 'Versions, newest first (T1.09)' })
  @ZodResponse({ status: 200, type: DocumentVersionsPageDto })
  @ApiProblem(401, 404, 501)
  versions(@Param() _p: DocumentIdParamDto): Promise<DocumentVersionsPageDto> {
    throw todo('GET /documents/{id}/versions', 'T1.09');
  }

  @Get(':id/versions/:n')
  @ApiOperation({ operationId: 'getDocumentVersion', summary: 'One version (T1.09)' })
  @ZodResponse({ status: 200, type: DocumentVersionDto })
  @ApiProblem(401, 404, 501)
  version(@Param() _p: DocumentVersionParamDto): Promise<DocumentVersionDto> {
    throw todo('GET /documents/{id}/versions/{n}', 'T1.09');
  }

  @Get(':id/activity')
  @ApiOperation({ operationId: 'listDocumentActivity', summary: 'Audit trail of the document for READ_META holders, newest first (T1.03)' })
  @ZodResponse({ status: 200, type: ActivityPageDto })
  @ApiProblem(401, 404, 501)
  activity(@Param() _p: DocumentIdParamDto, @Query() _q: ActivityQueryDto): Promise<ActivityPageDto> {
    throw todo('GET /documents/{id}/activity', 'T1.03');
  }
}
