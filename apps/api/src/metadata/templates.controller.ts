import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateTemplateFieldSchema,
  CreateTemplateSchema,
  TemplateFieldParamSchema,
  TemplateIdParamSchema,
  TemplateListPageSchema,
  TemplateListQuerySchema,
  TemplateSchema,
  UpdateTemplateFieldSchema,
  UpdateTemplateSchema,
  toETag,
} from '@dms/contracts';
import { TemplatesService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class TemplateDto extends createZodDto(TemplateSchema, { codec: true }) {}
class TemplateListPageDto extends createZodDto(TemplateListPageSchema, { codec: true }) {}
class TemplateListQueryDto extends createZodDto(TemplateListQuerySchema) {}
class CreateTemplateDto extends createZodDto(CreateTemplateSchema) {}
class UpdateTemplateDto extends createZodDto(UpdateTemplateSchema) {}
class CreateTemplateFieldDto extends createZodDto(CreateTemplateFieldSchema) {}
class UpdateTemplateFieldDto extends createZodDto(UpdateTemplateFieldSchema) {}
class TemplateIdParamDto extends createZodDto(TemplateIdParamSchema) {}
class TemplateFieldParamDto extends createZodDto(TemplateFieldParamSchema) {}

const IF_MATCH = { name: 'If-Match', required: true, description: 'ETag of the template, W/"<rowVersion>"' };

/** Metadata templates and fields (T4.01, D-21). Mutations need `admin.templates`. */
@ApiTags('templates')
@Controller(`${API_V1}/templates`)
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  @Get()
  @ApiOperation({ operationId: 'listTemplates', summary: 'Templates by name; status other than active (draft, retired, all) needs admin.templates' })
  @ZodResponse({ status: 200, type: TemplateListPageDto })
  @ApiProblem(400, 401, 403)
  list(@Query() q: TemplateListQueryDto): Promise<TemplateListPageDto> {
    return this.templates.list(q);
  }

  @Post()
  @Audited('template.created')
  @ApiOperation({ operationId: 'createTemplate', summary: 'Create a template, optionally with its fields (admin.templates)' })
  @ZodResponse({ status: 201, type: TemplateDto })
  @ApiProblem(400, 401, 403, 409)
  async create(@Body() body: CreateTemplateDto, @Res({ passthrough: true }) res: Response): Promise<TemplateDto> {
    const r = await this.templates.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/templates/${r.template.id}`);
    return r.template;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getTemplate', summary: 'A template with its fields (retired ones flagged); drafts need admin.templates. ETag = row version' })
  @ZodResponse({ status: 200, type: TemplateDto })
  @ApiProblem(400, 401, 404)
  async get(@Param() p: TemplateIdParamDto, @Res({ passthrough: true }) res: Response): Promise<TemplateDto> {
    const r = await this.templates.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.template;
  }

  @Patch(':id')
  @Audited('template.updated')
  @ApiOperation({ operationId: 'updateTemplate', summary: 'Rename, change status, reorder fields (fieldOrder) (admin.templates, If-Match)' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TemplateDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(
    @Param() p: TemplateIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateTemplateDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TemplateDto> {
    const r = await this.templates.update(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.template;
  }

  @Delete(':id')
  @Audited('template.deleted')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteTemplate', summary: 'Delete a template no document uses (admin.templates, If-Match); 409 when in use: retire it' })
  @ApiHeader(IF_MATCH)
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async remove(@Param() p: TemplateIdParamDto, @Headers('if-match') ifMatch: string | undefined): Promise<void> {
    await this.templates.remove(p.id, ifMatch);
  }

  @Post(':id/fields')
  @Audited('template.field_added')
  @ApiOperation({ operationId: 'addTemplateField', summary: 'Add a field (admin.templates, If-Match = template ETag); returns the template' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 201, type: TemplateDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async addField(
    @Param() p: TemplateIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: CreateTemplateFieldDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TemplateDto> {
    const r = await this.templates.addField(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/templates/${p.id}/fields/${r.fieldId}`);
    return r.template;
  }

  @Patch(':id/fields/:fieldId')
  @Audited('template.field_updated')
  @ApiOperation({
    operationId: 'updateTemplateField',
    summary: 'Change a field (admin.templates, If-Match = template ETag); key, type and multi only while not in use; retire with retired: true',
  })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TemplateDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async updateField(
    @Param() p: TemplateFieldParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateTemplateFieldDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TemplateDto> {
    const r = await this.templates.updateField(p.id, p.fieldId, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.template;
  }

  @Delete(':id/fields/:fieldId')
  @Audited('template.field_deleted')
  @ApiOperation({ operationId: 'deleteTemplateField', summary: 'Delete a field without values (admin.templates, If-Match); 409 when in use: retire it' })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: TemplateDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async deleteField(@Param() p: TemplateFieldParamDto, @Headers('if-match') ifMatch: string | undefined, @Res({ passthrough: true }) res: Response): Promise<TemplateDto> {
    const r = await this.templates.deleteField(p.id, p.fieldId, ifMatch);
    res.setHeader('ETag', toETag(r.etag));
    return r.template;
  }
}
