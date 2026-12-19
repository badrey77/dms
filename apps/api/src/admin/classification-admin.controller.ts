import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { RuleSetPage, RuleTestRequest, RuleTestResult } from '@dms/contracts';
import { ClassificationAdminService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class RuleSetPageDto extends createZodDto(RuleSetPage, { codec: true }) {}
class RuleTestRequestDto extends createZodDto(RuleTestRequest) {}
class RuleTestResultDto extends createZodDto(RuleTestResult, { codec: true }) {}

/** Classification rules admin (T9.20): `admin.templates`. The rules themselves are edited on the template (`classificationRules`, `extractionHints`). */
@ApiTags('admin')
@Controller(`${API_V1}/admin/classification`)
export class ClassificationAdminController {
  constructor(private readonly admin: ClassificationAdminService) {}

  @Get('rules')
  @ApiOperation({ operationId: 'listClassificationRules', summary: 'Every template with its classification rules and extraction hints (admin.templates)' })
  @ZodResponse({ status: 200, type: RuleSetPageDto })
  @ApiProblem(401, 403)
  list(): Promise<RuleSetPageDto> {
    return this.admin.listRules() as Promise<RuleSetPageDto>;
  }

  @Post('test')
  @HttpCode(200)
  @Audited('classification.tested', { by: 'interceptor' })
  @ApiOperation({
    operationId: 'testClassificationRules',
    summary: 'Dry run on a document the caller can read: classification candidates with their matches, and the values the best (or chosen) template would extract. Nothing is written (admin.templates)',
  })
  @ZodResponse({ status: 200, type: RuleTestResultDto })
  @ApiProblem(400, 401, 403, 404)
  test(@Body() body: RuleTestRequestDto): Promise<RuleTestResultDto> {
    return this.admin.test(body) as Promise<RuleTestResultDto>;
  }
}
