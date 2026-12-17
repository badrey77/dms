import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiExtraModels, ApiHeader, ApiOperation, ApiTags, getSchemaPath } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateIngestFormFields,
  CreateIngestRequest,
  DIRECT_INGEST_MAX_BYTES,
  IngestJob,
  IngestJobIdParam,
  IngestJobPage,
  ListIngestQuery,
  RetryIngestQuery,
} from '@dms/contracts';
import { AppError, IngestService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { Idempotent } from '../http/idempotency.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';
import { requireIdempotencyKey, traceparentOf } from './idempotency.js';

class CreateIngestDto extends createZodDto(CreateIngestRequest) {}
class IngestJobDto extends createZodDto(IngestJob, { codec: true }) {}
class IngestJobPageDto extends createZodDto(IngestJobPage, { codec: true }) {}
class IngestJobIdParamDto extends createZodDto(IngestJobIdParam) {}
class ListIngestQueryDto extends createZodDto(ListIngestQuery) {}
class RetryIngestQueryDto extends createZodDto(RetryIngestQuery) {}

interface MulterFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/** Ingest jobs (T1.22, D-03): every new document or version goes through the pipeline. */
@ApiTags('ingest')
@ApiExtraModels(CreateIngestDto)
@Controller(`${API_V1}/ingest`)
export class IngestController {
  constructor(private readonly ingest: IngestService) {}

  @Post()
  @HttpCode(202)
  @Audited('ingest.created', { by: 'service' })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: DIRECT_INGEST_MAX_BYTES, files: 1, fields: 10 },
    }),
  )
  @ApiOperation({
    operationId: 'createIngestJob',
    summary:
      'Create an ingest job from a completed upload (JSON), or from one small file (multipart, < 20 MB)',
    requestBody: {
      required: true,
      content: {
        'application/json': { schema: { $ref: getSchemaPath(CreateIngestDto) } },
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: ['file', 'targetFolderId'],
            properties: {
              file: { type: 'string', format: 'binary' },
              targetFolderId: { type: 'string', format: 'uuid' },
              comment: { type: 'string', maxLength: 2000 },
              ocrLanguage: {
                type: 'string',
                maxLength: 40,
                description: 'tesseract language spec (eng, ara, ara+eng) or auto',
              },
            },
          },
        },
      },
    },
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ZodResponse({
    status: 202,
    type: IngestJobDto,
    description: 'Accepted; Location points at the job',
  })
  @ApiProblem(400, 401, 403, 404, 409, 410, 413, 422)
  async create(
    @Req() req: Request & { file?: MulterFile },
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('traceparent') traceparent: string | undefined,
    @Body() body: unknown,
  ): Promise<IngestJobDto> {
    const idem = requireIdempotencyKey(key);
    const opts = traceparentOf(traceparent);
    let job: IngestJob;
    if (req.is('multipart/form-data')) {
      const file = req.file;
      if (!file) throw new AppError('VALIDATION_FAILED', 'multipart ingest needs a `file` part');
      const fields = CreateIngestFormFields.safeParse(body);
      if (!fields.success)
        throw new AppError(
          'VALIDATION_FAILED',
          fields.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      ({ job } = await this.ingest.createDirect(
        {
          filename: file.originalname,
          contentType: file.mimetype || 'application/octet-stream',
          data: file.buffer,
        },
        fields.data,
        idem,
        opts,
      ));
    } else {
      const parsed = CreateIngestRequest.safeParse(body);
      if (!parsed.success)
        throw new AppError(
          'VALIDATION_FAILED',
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      ({ job } = await this.ingest.create(parsed.data, idem, opts));
    }
    res.setHeader('Location', `/${API_V1}/ingest/${job.id}`);
    return job;
  }

  @Get()
  @ApiOperation({
    operationId: 'listIngestJobs',
    summary:
      'Ingest jobs, newest first; cursor paginated. Own jobs by default ("My uploads"); submittedBy=all or another user needs ingest.read, ingest.admin or admin.pipeline (403 PERMISSION_REQUIRED)',
  })
  @ZodResponse({ status: 200, type: IngestJobPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListIngestQueryDto): Promise<IngestJobPageDto> {
    return this.ingest.list(q);
  }

  @Get(':id')
  @ApiOperation({
    operationId: 'getIngestJob',
    summary: 'An ingest job with its stage runs and errors (submitter, or ingest.read / ingest.admin / admin.pipeline)',
  })
  @ZodResponse({ status: 200, type: IngestJobDto })
  @ApiProblem(400, 401, 404)
  get(@Param() p: IngestJobIdParamDto): Promise<IngestJobDto> {
    return this.ingest.get(p.id);
  }

  @Post(':id/retry')
  @HttpCode(202)
  @Audited('ingest.retried', { by: 'service' })
  @Idempotent({ required: true })
  @ApiOperation({
    operationId: 'retryIngestJob',
    summary:
      'Retry a failed job from the stage that failed (or an earlier fromStage). Only when the job is retryable; never for malware',
  })
  @ZodResponse({
    status: 202,
    type: IngestJobDto,
    description: 'Queued again; Location points at the job',
  })
  @ApiProblem(400, 401, 404, 409, 422)
  async retry(
    @Param() p: IngestJobIdParamDto,
    @Query() q: RetryIngestQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IngestJobDto> {
    const job = await this.ingest.retry(p.id, q.fromStage);
    res.setHeader('Location', `/${API_V1}/ingest/${job.id}`);
    return job;
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Audited('ingest.cancelled', { by: 'service' })
  @Idempotent({ required: false })
  @ApiOperation({
    operationId: 'cancelIngestJob',
    summary: 'Cancel a queued, running, in-review or failed job (a cancelled job is returned as is)',
  })
  @ZodResponse({ status: 200, type: IngestJobDto })
  @ApiProblem(400, 401, 404, 409)
  cancel(@Param() p: IngestJobIdParamDto): Promise<IngestJobDto> {
    return this.ingest.cancel(p.id);
  }
}
