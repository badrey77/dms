import { Body, Controller, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CompleteUploadRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  IngestJobIdParam,
  Upload,
} from '@dms/contracts';
import { UploadsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';
import { requireIdempotencyKey } from './idempotency.js';

class CreateUploadDto extends createZodDto(CreateUploadRequest) {}
class CreateUploadResponseDto extends createZodDto(CreateUploadResponse, { codec: true }) {}
class CompleteUploadDto extends createZodDto(CompleteUploadRequest) {}
class UploadDto extends createZodDto(Upload, { codec: true }) {}
class UploadIdParamDto extends createZodDto(IngestJobIdParam) {}

/** Uploads (T1.21, D-13): presigned PUT (or multipart parts) straight to the staging volume. */
@ApiTags('uploads')
@Controller(`${API_V1}/uploads`)
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  @Post()
  @Audited('upload.created', { by: 'service' })
  @ApiOperation({
    operationId: 'createUpload',
    summary:
      'Start an upload: presigned PUT URL (or multipart part URLs above 64 MiB) to the staging volume',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ZodResponse({ status: 201, type: CreateUploadResponseDto })
  @ApiProblem(400, 401, 403, 413, 422)
  create(
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: CreateUploadDto,
  ): Promise<CreateUploadResponseDto> {
    return this.uploads.create(body, requireIdempotencyKey(key));
  }

  @Post(':id/complete')
  @HttpCode(200)
  @Audited('upload.completed', { by: 'service' })
  @ApiOperation({
    operationId: 'completeUpload',
    summary: 'Mark an upload complete (checks the stored size; completes multipart uploads)',
  })
  @ZodResponse({ status: 200, type: UploadDto })
  @ApiProblem(400, 401, 404, 409, 410, 422)
  complete(@Param() p: UploadIdParamDto, @Body() body: CompleteUploadDto): Promise<UploadDto> {
    return this.uploads.complete(p.id, body);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getUpload', summary: 'An upload of the caller' })
  @ZodResponse({ status: 200, type: UploadDto })
  @ApiProblem(400, 401, 404)
  get(@Param() p: UploadIdParamDto): Promise<UploadDto> {
    return this.uploads.get(p.id);
  }
}
