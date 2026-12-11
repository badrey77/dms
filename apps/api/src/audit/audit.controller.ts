import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { AuditPageSchema, AuditQuerySchema, AuditVerifySchema } from '@dms/contracts';
import { AuditLogService } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class AuditPageDto extends createZodDto(AuditPageSchema, { codec: true }) {}
class AuditQueryDto extends createZodDto(AuditQuerySchema) {}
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

  @Get('verify')
  @ApiOperation({ operationId: 'verifyAuditChain', summary: 'Recompute the tenant’s audit hash chain and report the first broken link (audit.read)' })
  @ZodResponse({ status: 200, type: AuditVerifyDto })
  @ApiProblem(401, 403)
  verify(): Promise<AuditVerifyDto> {
    return this.log.verify();
  }
}
