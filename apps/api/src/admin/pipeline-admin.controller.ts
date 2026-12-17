import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  AdminJobsQuery,
  BulkRetryRequest,
  BulkRetryResult,
  IngestJob,
  IngestJobIdParam,
  IngestJobPage,
  PipelineStats,
  RetryIngestQuery,
} from '@dms/contracts';
import { IngestService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { Idempotent } from '../http/idempotency.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class AdminJobsQueryDto extends createZodDto(AdminJobsQuery) {}
class IngestJobPageDto extends createZodDto(IngestJobPage, { codec: true }) {}
class IngestJobDto extends createZodDto(IngestJob, { codec: true }) {}
class IngestJobIdParamDto extends createZodDto(IngestJobIdParam) {}
class RetryIngestQueryDto extends createZodDto(RetryIngestQuery) {}
class BulkRetryRequestDto extends createZodDto(BulkRetryRequest) {}
class BulkRetryResultDto extends createZodDto(BulkRetryResult) {}
class PipelineStatsDto extends createZodDto(PipelineStats, { codec: true }) {}

/**
 * Pipeline monitor (T8.23): every user's ingest jobs of the workspace, retry from a stage, cancel, and the
 * stage/status counters. `admin.pipeline` or `ingest.admin` (403 PERMISSION_REQUIRED otherwise); jobs of other
 * workspaces do not exist here (404), the same way as on `/ingest`.
 */
@ApiTags('admin')
@Controller(`${API_V1}/admin`)
export class PipelineAdminController {
  constructor(private readonly ingest: IngestService) {}

  @Get('jobs')
  @ApiOperation({
    operationId: 'listAdminJobs',
    summary:
      'All ingest jobs of the workspace, newest first, cursor paginated; filter by status, stage, submitter or failure code (admin.pipeline)',
  })
  @ZodResponse({ status: 200, type: IngestJobPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: AdminJobsQueryDto): Promise<IngestJobPageDto> {
    return this.ingest.adminList(q);
  }

  @Post('jobs/retry')
  @HttpCode(200)
  @Audited('ingest.bulk_retried')
  @Idempotent({ required: true })
  @ApiOperation({
    operationId: 'bulkRetryAdminJobs',
    summary:
      'Retry several failed jobs (admin.pipeline): each from its failed stage, or from `fromStage`. Jobs that cannot be retried are listed in `skipped`',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ZodResponse({ status: 200, type: BulkRetryResultDto })
  @ApiProblem(400, 401, 403)
  bulkRetry(@Body() body: BulkRetryRequestDto): Promise<BulkRetryResultDto> {
    return this.ingest.adminBulkRetry(body.ids, body.fromStage);
  }

  @Post('jobs/:id/retry')
  @HttpCode(202)
  @Audited('ingest.retried', { by: 'service' })
  @Idempotent({ required: true })
  @ApiOperation({
    operationId: 'retryAdminJob',
    summary:
      'Retry a failed job from its failed stage or an earlier `fromStage` (admin.pipeline). Earlier stage outputs are reused (no re-normalize when retrying from ocr); only malware cannot be retried',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ZodResponse({ status: 202, type: IngestJobDto, description: 'Queued again' })
  @ApiProblem(400, 401, 403, 404, 409, 422)
  async retry(
    @Param() p: IngestJobIdParamDto,
    @Query() q: RetryIngestQueryDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IngestJobDto> {
    const job = await this.ingest.retry(p.id, q.fromStage, { admin: true });
    res.setHeader('Location', `/${API_V1}/ingest/${job.id}`);
    return job;
  }

  @Post('jobs/:id/cancel')
  @HttpCode(200)
  @Audited('ingest.cancelled', { by: 'service' })
  @Idempotent({ required: false })
  @ApiOperation({
    operationId: 'cancelAdminJob',
    summary: 'Cancel a queued, running, in-review or failed job (admin.pipeline)',
  })
  @ZodResponse({ status: 200, type: IngestJobDto })
  @ApiProblem(400, 401, 403, 404, 409)
  cancel(@Param() p: IngestJobIdParamDto): Promise<IngestJobDto> {
    return this.ingest.cancel(p.id, { admin: true });
  }

  @Get('pipeline/stats')
  @ApiOperation({
    operationId: 'getPipelineStats',
    summary:
      'Pipeline counters (admin.pipeline): jobs by status and stage, failures by code, throughput, mean stage durations, OCR pages this month',
  })
  @ZodResponse({ status: 200, type: PipelineStatsDto })
  @ApiProblem(401, 403)
  stats(): Promise<PipelineStatsDto> {
    return this.ingest.adminStats();
  }
}
