import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ApplyRedactions,
  ApplyRedactionsParams,
  FindTextParams,
  FindTextQuery,
  RedactionAccepted,
  RedactionRunList,
  TextMatchList,
} from '@dms/contracts';
import { RedactionService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class ApplyRedactionsDto extends createZodDto(ApplyRedactions) {}
class VersionParamsDto extends createZodDto(ApplyRedactionsParams) {}
class FindTextParamsDto extends createZodDto(FindTextParams) {}
class FindTextQueryDto extends createZodDto(FindTextQuery) {}
class RedactionAcceptedDto extends createZodDto(RedactionAccepted, { codec: true }) {}
class RedactionRunListDto extends createZodDto(RedactionRunList, { codec: true }) {}
class TextMatchListDto extends createZodDto(TextMatchList, { codec: true }) {}

/** Redaction burn-in (T11.01, D-18) and the phrase finder that feeds redaction marks. */
@ApiTags('redactions')
@Controller(`${API_V1}/documents`)
export class RedactionController {
  constructor(private readonly redactions: RedactionService) {}

  @Post(':id/versions/:n/redactions/apply')
  @HttpCode(202)
  @Audited('redaction.requested')
  @ApiOperation({
    operationId: 'applyRedactions',
    summary:
      'Burn the version\'s pending redaction marks into a redacted copy (REDACT). 202 with the run id; the copy is produced by the worker, ' +
      'then the marks become `applied` (immutable). Emits `redaction.requested`, later `redaction.applied`. 422 NO_PENDING_REDACTIONS when no mark is pending, ' +
      '409 REDACTION_IN_PROGRESS while another run of the version is open',
  })
  @ZodResponse({ status: 202, type: RedactionAcceptedDto })
  @ApiProblem(400, 401, 403, 404, 409, 422, 503)
  apply(@Param() p: VersionParamsDto, @Body() body: ApplyRedactionsDto): Promise<RedactionAcceptedDto> {
    return this.redactions.apply(p.id, p.n, body);
  }

  @Get(':id/versions/:n/redactions')
  @ApiOperation({
    operationId: 'listRedactions',
    summary: 'Redaction runs of a version, newest revision first, with their progress (READ_CONTENT)',
  })
  @ZodResponse({ status: 200, type: RedactionRunListDto })
  @ApiProblem(400, 401, 403, 404)
  list(@Param() p: VersionParamsDto): Promise<RedactionRunListDto> {
    return this.redactions.list(p.id, p.n);
  }

  @Get(':id/versions/:n/text/find')
  @ApiOperation({
    operationId: 'findDocumentText',
    summary:
      'Where a phrase is on the pages of a version: one box per text line of every match (page fractions), ready to become redaction marks. ' +
      'Reads the text the caller may see (a caller without VIEW_UNREDACTED searches the redacted copy). READ_CONTENT',
  })
  @ZodResponse({ status: 200, type: TextMatchListDto })
  @ApiProblem(400, 401, 403, 404, 409, 503)
  find(@Param() p: FindTextParamsDto, @Query() q: FindTextQueryDto): Promise<TextMatchListDto> {
    return this.redactions.findText(p.id, p.n, q.q, q.page);
  }
}
