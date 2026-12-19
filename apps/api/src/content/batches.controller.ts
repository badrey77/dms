import { Controller, Get, Headers, HttpCode, Param, Post, Query, Req, Res, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  BatchIdParam,
  BatchRowPage,
  BatchRowsQuery,
  BatchSubmitResult,
  CreateBatchFormFields,
  IngestBatch,
  IngestBatchPage,
  ListBatchesQuery,
} from '@dms/contracts';
import { AppError, BulkImportService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';
import { requireIdempotencyKey, traceparentOf } from './idempotency.js';

class BatchSubmitResultDto extends createZodDto(BatchSubmitResult, { codec: true }) {}
class IngestBatchDto extends createZodDto(IngestBatch, { codec: true }) {}
class IngestBatchPageDto extends createZodDto(IngestBatchPage, { codec: true }) {}
class BatchRowPageDto extends createZodDto(BatchRowPage, { codec: true }) {}
class BatchIdParamDto extends createZodDto(BatchIdParam) {}
class ListBatchesQueryDto extends createZodDto(ListBatchesQuery) {}
class BatchRowsQueryDto extends createZodDto(BatchRowsQuery) {}

/** Largest ZIP accepted by `POST /ingest/batches` (held in memory); bigger imports use an inbox prefix. */
export const BULK_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;

interface MulterFile {
  originalname: string;
  size: number;
  buffer: Buffer;
}

/** Bulk import (T10.20). Registered before `IngestController` so that `batches` is not read as a job id. */
@ApiTags('ingest')
@Controller(`${API_V1}/ingest/batches`)
export class BatchesController {
  constructor(private readonly bulk: BulkImportService) {}

  @Post()
  @HttpCode(202)
  @Audited('ingest_batch.created', { by: 'service' })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'manifest', maxCount: 1 },
        { name: 'archive', maxCount: 1 },
      ],
      { limits: { fileSize: BULK_ARCHIVE_MAX_BYTES, files: 2, fields: 10 } },
    ),
  )
  @ApiOperation({
    operationId: 'createIngestBatch',
    summary:
      'Bulk import from a CSV manifest (file, folder, template, then one column per field) and a ZIP `archive` or an inbox `s3Prefix`. ' +
      '`dryRun=true` answers 200 with the row errors by CSV line ("row 57: unknown template \'Invoce\'") and creates nothing. ' +
      'Otherwise all rows are valid (400 VALIDATION_FAILED lists the bad ones) and one batch with one ingest job per row is created (202). Idempotency-Key required unless dryRun',
    requestBody: {
      required: true,
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: ['manifest'],
            properties: {
              manifest: { type: 'string', format: 'binary', description: 'CSV, UTF-8; header line with `file`, `folder`, `template` and field keys' },
              archive: { type: 'string', format: 'binary', description: 'ZIP with the files named in the manifest (or send `s3Prefix`)' },
              s3Prefix: { type: 'string', description: 'Files under tenants/<tenant>/inbox/<s3Prefix>/ of the staging volume' },
              dryRun: { type: 'boolean', default: false },
              name: { type: 'string', maxLength: 200 },
            },
          },
        },
      },
    },
  })
  @ApiHeader({ name: 'Idempotency-Key', required: false })
  @ZodResponse({ status: 202, type: BatchSubmitResultDto, description: '202 when the batch was created, 200 for a dry run' })
  @ApiProblem(400, 401, 403, 404, 413, 422)
  async create(
    @Req() req: Request & { files?: { manifest?: MulterFile[]; archive?: MulterFile[] } },
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') key: string | undefined,
    @Headers('traceparent') traceparent: string | undefined,
  ): Promise<BatchSubmitResultDto> {
    const manifest = req.files?.manifest?.[0];
    if (!manifest) throw new AppError('VALIDATION_FAILED', 'the multipart request needs a `manifest` file (CSV)');
    const fields = CreateBatchFormFields.safeParse(req.body ?? {});
    if (!fields.success)
      throw new AppError('VALIDATION_FAILED', fields.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const result = await this.bulk.submit({
      manifest: manifest.buffer,
      archive: req.files?.archive?.[0]?.buffer,
      s3Prefix: fields.data.s3Prefix,
      dryRun: fields.data.dryRun,
      name: fields.data.name,
      idempotencyKey: fields.data.dryRun ? (key ?? 'dry-run') : requireIdempotencyKey(key),
      traceparent: traceparentOf(traceparent).traceparent,
    });
    if (result.dryRun) res.status(200);
    else if (result.batch) res.setHeader('Location', `/${API_V1}/ingest/batches/${result.batch.id}`);
    return result;
  }

  @Get()
  @ApiOperation({
    operationId: 'listIngestBatches',
    summary: 'Bulk batches, newest first. Own batches by default; submittedBy=all needs ingest.read, ingest.admin or admin.pipeline',
  })
  @ZodResponse({ status: 200, type: IngestBatchPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListBatchesQueryDto): Promise<IngestBatchPageDto> {
    return this.bulk.list(q);
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getIngestBatch', summary: 'A batch with its progress: rows by state' })
  @ZodResponse({ status: 200, type: IngestBatchDto })
  @ApiProblem(400, 401, 404)
  get(@Param() p: BatchIdParamDto): Promise<IngestBatchDto> {
    return this.bulk.get(p.id);
  }

  @Get(':id/rows')
  @ApiOperation({ operationId: 'listIngestBatchRows', summary: 'The rows of a batch with their job state and error, by CSV line; filter with ?state=' })
  @ZodResponse({ status: 200, type: BatchRowPageDto })
  @ApiProblem(400, 401, 404)
  rows(@Param() p: BatchIdParamDto, @Query() q: BatchRowsQueryDto): Promise<BatchRowPageDto> {
    return this.bulk.rows(p.id, q);
  }
}
