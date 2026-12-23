import { Controller, Get, HttpCode, Param, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { AuditExportIdParamSchema, AuditExportQuerySchema, AuditExportSchema, AuditPageSchema, AuditQuerySchema, AuditVerifySchema } from '@dms/contracts';
import { AuditLogService } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class AuditPageDto extends createZodDto(AuditPageSchema, { codec: true }) {}
class AuditQueryDto extends createZodDto(AuditQuerySchema) {}
class ExportQueryDto extends createZodDto(AuditExportQuerySchema) {}
class ExportDto extends createZodDto(AuditExportSchema) {}
class ExportIdDto extends createZodDto(AuditExportIdParamSchema) {}
class AuditVerifyDto extends createZodDto(AuditVerifySchema, { codec: true }) {}

/** Audit log (T2.07): search and chain verification, permission `audit.read`; queries are audited. */
@ApiTags('audit')
@Controller(`${API_V1}/audit`)
export class AuditController {
  constructor(private readonly log: AuditLogService) {}

  @Get()
  @ApiOperation({ operationId: 'listAuditEvents', summary: 'Audit events of the tenant, newest first, with filters (audit.read); each row shows its seal position' })
  @ZodResponse({ status: 200, type: AuditPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: AuditQueryDto): Promise<AuditPageDto> {
    return this.log.list(q);
  }

  @Get('export')
  @HttpCode(202)
  @ApiOperation({
    operationId: 'exportAuditEvents',
    summary:
      'Queue a CSV export of the audit events matching the same filters as the list (actorId, action, resourceType, resourceId, documentId, outcome, from, to; audit.export). 202 with the job: poll statusUrl until done, then GET downloadUrl. At most 200000 rows (truncated=true past that)',
  })
  @ZodResponse({ status: 202, type: ExportDto })
  @ApiProblem(400, 401, 403)
  requestExport(@Query() q: ExportQueryDto): Promise<ExportDto> {
    return this.log.requestExport(q);
  }

  @Get('exports/:id')
  @ApiOperation({ operationId: 'getAuditExport', summary: 'Status of an export job (audit.export)' })
  @ZodResponse({ status: 200, type: ExportDto })
  @ApiProblem(401, 403, 404)
  exportStatus(@Param() p: ExportIdDto): Promise<ExportDto> {
    return this.log.exportStatus(p.id);
  }

  @Get('exports/:id/download')
  @ApiOperation({ operationId: 'downloadAuditExport', summary: 'The CSV of a finished export (UTF-8 with BOM, one row per event, details as JSON); 409 while not ready (audit.export). Kept for 24 hours' })
  @ApiProduces('text/csv')
  @ApiResponse({ status: 200, description: 'The CSV', content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiProblem(401, 403, 404, 409)
  async download(@Param() p: ExportIdDto, @Res() res: Response): Promise<void> {
    const r = await this.log.exportDownload(p.id);
    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-${p.id.slice(0, 8)}.csv"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Length', String(r.csv.length));
    res.end(r.csv);
  }

  @Get('verify')
  @ApiOperation({ operationId: 'verifyAuditChain', summary: 'Recompute the tenant’s audit hash chain and report the first broken link (audit.read)' })
  @ZodResponse({ status: 200, type: AuditVerifyDto })
  @ApiProblem(401, 403)
  verify(): Promise<AuditVerifyDto> {
    return this.log.verify();
  }
}
