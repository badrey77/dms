import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ApproveDispositionSchema,
  CreateDispositionResultSchema,
  CreateDispositionSchema,
  DispositionBatchDetailSchema,
  DispositionBatchPageSchema,
  DispositionBatchSchema,
  DispositionIdParamSchema,
  DispositionItemPageSchema,
  DispositionItemsQuerySchema,
  DocumentDispositionSchema,
  DocumentIdParamSchema,
  ListDispositionsQuerySchema,
  RejectDispositionSchema,
  RetentionDuePageSchema,
  RetentionDueQuerySchema,
  RetentionSweepRequestSchema,
  RetentionSweepResultSchema,
  toETag,
} from '@dms/contracts';
import { DispositionService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DueQueryDto extends createZodDto(RetentionDueQuerySchema) {}
class DuePageDto extends createZodDto(RetentionDuePageSchema) {}
class SweepRequestDto extends createZodDto(RetentionSweepRequestSchema) {}
class SweepResultDto extends createZodDto(RetentionSweepResultSchema) {}
class ListDispositionsQueryDto extends createZodDto(ListDispositionsQuerySchema) {}
class BatchPageDto extends createZodDto(DispositionBatchPageSchema) {}
class DispositionBatchDto extends createZodDto(DispositionBatchSchema) {}
class BatchDetailDto extends createZodDto(DispositionBatchDetailSchema) {}
class CreateDispositionDto extends createZodDto(CreateDispositionSchema) {}
class CreateResultDto extends createZodDto(CreateDispositionResultSchema) {}
class DispositionIdParamDto extends createZodDto(DispositionIdParamSchema) {}
class DispositionItemsQueryDto extends createZodDto(DispositionItemsQuerySchema) {}
class ItemPageDto extends createZodDto(DispositionItemPageSchema) {}
class ApproveDispositionDto extends createZodDto(ApproveDispositionSchema) {}
class RejectDispositionDto extends createZodDto(RejectDispositionSchema) {}
class DocumentIdParamDto extends createZodDto(DocumentIdParamSchema) {}
class DocumentDispositionDto extends createZodDto(DocumentDispositionSchema) {}

const IF_MATCH = { name: 'If-Match', required: false, description: 'ETag of the batch, W/"<rowVersion>"; checked when sent' };

/** The due list and the sweep (T15.01): `records.manage`. */
@ApiTags('records')
@Controller(`${API_V1}/retention`)
export class RetentionDueController {
  constructor(private readonly disposition: DispositionService) {}

  @Get('due')
  @ApiOperation({
    operationId: 'listRetentionDue',
    summary:
      'Documents past their disposition date (clock = the workspace clock), oldest first, with schedule, trigger and due dates, record flag, and held documents flagged as excluded (LEGAL_HOLD_ACTIVE with the holds). Filters: state eligible|held|all, scheduleId, q. totals count the whole due set',
  })
  @ZodResponse({ status: 200, type: DuePageDto })
  @ApiProblem(400, 401, 403)
  due(@Query() q: DueQueryDto): Promise<DuePageDto> {
    return this.disposition.due(q);
  }

  @Post('sweep')
  @HttpCode(200)
  @Audited('retention.swept', { by: 'service' })
  @ApiOperation({
    operationId: 'sweepRetention',
    summary:
      'Examine the due set (at most the per-run cap, DISPOSITION_SWEEP_CAP) and report eligible, held and already-batched documents. dryRun writes nothing. createBatch proposes the eligible ones as a pending_approval batch (source sweep). The daily job reports only',
  })
  @ZodResponse({ status: 200, type: SweepResultDto })
  @ApiProblem(400, 401, 403)
  sweep(@Body() body: SweepRequestDto): Promise<SweepResultDto> {
    return this.disposition.sweep(body);
  }
}

/** Disposition batches (T15.01, T15.02). */
@ApiTags('records')
@Controller(`${API_V1}/dispositions`)
export class DispositionsController {
  constructor(private readonly disposition: DispositionService) {}

  @Get()
  @ApiOperation({ operationId: 'listDispositions', summary: 'Disposition batches, newest first (records.manage or records.dispose_approve)' })
  @ZodResponse({ status: 200, type: BatchPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: ListDispositionsQueryDto): Promise<BatchPageDto> {
    return this.disposition.list(q);
  }

  @Post()
  @Audited('disposition_batch.created')
  @ApiOperation({
    operationId: 'createDisposition',
    summary:
      'Create a batch from due documents: documentIds (up to 1000) or all:true (every eligible due document, up to 1000, optionally one scheduleId). Held, not-due and already-batched documents are left out and listed in skipped; 422 RECORD_RULE_FAILED when nothing is eligible. The batch is pending_approval, or approved at once when no schedule in it requires approval',
  })
  @ZodResponse({ status: 201, type: CreateResultDto })
  @ApiProblem(400, 401, 403, 409, 422)
  async create(@Body() body: CreateDispositionDto, @Res({ passthrough: true }) res: Response): Promise<CreateResultDto> {
    const r = await this.disposition.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/dispositions/${r.item.id}`);
    return { ...r.item, skipped: r.skipped };
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getDisposition', summary: 'One batch with its first 200 items and its log (who, when, what)' })
  @ZodResponse({ status: 200, type: BatchDetailDto })
  @ApiProblem(401, 403, 404)
  async get(@Param() p: DispositionIdParamDto, @Res({ passthrough: true }) res: Response): Promise<BatchDetailDto> {
    const r = await this.disposition.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Get(':id/items')
  @ApiOperation({ operationId: 'listDispositionItems', summary: 'Items of a batch by document name, optionally one status' })
  @ZodResponse({ status: 200, type: ItemPageDto })
  @ApiProblem(400, 401, 403, 404)
  items(@Param() p: DispositionIdParamDto, @Query() q: DispositionItemsQueryDto): Promise<ItemPageDto> {
    return this.disposition.items(p.id, q);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @Audited('disposition_batch.approved')
  @ApiOperation({
    operationId: 'approveDisposition',
    summary: 'Approve a pending batch (records.dispose_approve). confirm must be the batch id or its code (422 CONFIRMATION_MISMATCH otherwise). The executor then runs: approved -> executing -> done | partially_failed',
  })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: DispositionBatchDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422)
  async approve(@Param() p: DispositionIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: ApproveDispositionDto, @Res({ passthrough: true }) res: Response): Promise<DispositionBatchDto> {
    const r = await this.disposition.approve(p.id, ifMatch, body.confirm);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Audited('disposition_batch.rejected')
  @ApiOperation({ operationId: 'rejectDisposition', summary: 'Reject a pending batch with a reason (records.dispose_approve). The documents are untouched and return to the due list' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: DispositionBatchDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async reject(@Param() p: DispositionIdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: RejectDispositionDto, @Res({ passthrough: true }) res: Response): Promise<DispositionBatchDto> {
    const r = await this.disposition.reject(p.id, ifMatch, body.reason);
    res.setHeader('ETag', toETag(r.etag));
    return r.item;
  }
}

/** The stub and the certificate of a disposed document (T15.02): READ_META on the document. */
@ApiTags('records')
@Controller(`${API_V1}/documents`)
export class DocumentDispositionController {
  constructor(private readonly disposition: DispositionService) {}

  @Get(':id/disposition')
  @ApiOperation({ operationId: 'getDocumentDisposition', summary: 'The metadata stub of a disposed document: name, schedule, disposal date, batch, approver, what was destroyed, certificate number. 404 when the document was not disposed' })
  @ZodResponse({ status: 200, type: DocumentDispositionDto })
  @ApiProblem(401, 404)
  stub(@Param() p: DocumentIdParamDto): Promise<DocumentDispositionDto> {
    return this.disposition.stub(p.id);
  }

  @Get(':id/disposition-certificate')
  @ApiOperation({ operationId: 'getDispositionCertificate', summary: 'The certificate of destruction (PDF) of a disposed document' })
  @ApiProduces('application/pdf')
  @ApiResponse({ status: 200, description: 'The certificate', content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } })
  @ApiProblem(401, 404)
  async certificate(@Param() p: DocumentIdParamDto, @Res() res: Response): Promise<void> {
    const c = await this.disposition.certificate(p.id);
    res.status(200);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${c.certificateNo}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', String(c.pdf.length));
    res.end(c.pdf);
  }
}
