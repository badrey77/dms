import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  AnnotationIdParamSchema,
  AnnotationListQuerySchema,
  AnnotationListSchema,
  AnnotationSchema,
  CreateAnnotationQuerySchema,
  CreateAnnotationSchema,
  IdParamSchema,
  UpdateAnnotationSchema,
  toETag,
} from '@dms/contracts';
import { AnnotationsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class AnnotationDto extends createZodDto(AnnotationSchema, { codec: true }) {}
class AnnotationListDto extends createZodDto(AnnotationListSchema, { codec: true }) {}
class AnnotationListQueryDto extends createZodDto(AnnotationListQuerySchema) {}
class CreateAnnotationDto extends createZodDto(CreateAnnotationSchema) {}
class CreateAnnotationQueryDto extends createZodDto(CreateAnnotationQuerySchema) {}
class UpdateAnnotationDto extends createZodDto(UpdateAnnotationSchema) {}
class DocumentIdParamDto extends createZodDto(IdParamSchema) {}
class AnnotationIdParamDto extends createZodDto(AnnotationIdParamSchema) {}

/** Annotations of a document version (T6.01). Writes always target the current version. */
@ApiTags('annotations')
@Controller(`${API_V1}/documents`)
export class AnnotationsController {
  constructor(private readonly annotations: AnnotationsService) {}

  @Get(':id/annotations')
  @ApiOperation({
    operationId: 'listAnnotations',
    summary: 'Annotations of a version (default current; ?version=n), in reading order; ?type=note,highlight and ?page=n filter. READ_CONTENT',
  })
  @ZodResponse({ status: 200, type: AnnotationListDto })
  @ApiProblem(400, 401, 403, 404)
  list(@Param() p: DocumentIdParamDto, @Query() q: AnnotationListQueryDto): Promise<AnnotationListDto> {
    return this.annotations.list(p.id, q);
  }

  @Post(':id/annotations')
  @Audited('annotation.created')
  @ApiOperation({
    operationId: 'createAnnotation',
    summary:
      'Add an annotation to the current version (ANNOTATE; redaction marks need REDACT and are stored pending with a reason code). 409 VERSION_NOT_CURRENT for an older version',
  })
  @ZodResponse({ status: 201, type: AnnotationDto })
  @ApiProblem(400, 401, 403, 404, 409, 422)
  async create(
    @Param() p: DocumentIdParamDto,
    @Query() q: CreateAnnotationQueryDto,
    @Body() body: CreateAnnotationDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AnnotationDto> {
    const r = await this.annotations.create(p.id, body, q.version);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/documents/${p.id}/annotations/${r.annotation.id}`);
    return r.annotation;
  }

  @Get(':id/annotations/:aid')
  @ApiOperation({ operationId: 'getAnnotation', summary: 'One annotation (READ_CONTENT). ETag = row version' })
  @ZodResponse({ status: 200, type: AnnotationDto })
  @ApiProblem(400, 401, 403, 404)
  async get(@Param() p: AnnotationIdParamDto, @Res({ passthrough: true }) res: Response): Promise<AnnotationDto> {
    const r = await this.annotations.get(p.id, p.aid);
    res.setHeader('ETag', toETag(r.etag));
    return r.annotation;
  }

  @Patch(':id/annotations/:aid')
  @Audited('annotation.updated')
  @ApiOperation({
    operationId: 'updateAnnotation',
    summary: 'Change geometry, colour or payload (the type never changes). Author or MANAGE_ACL holder, who still holds ANNOTATE (REDACT for redactions); applied redactions are immutable',
  })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the annotation (its row version); 412 when stale, 428 when missing' })
  @ZodResponse({ status: 200, type: AnnotationDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(
    @Param() p: AnnotationIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateAnnotationDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AnnotationDto> {
    const r = await this.annotations.update(p.id, p.aid, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.annotation;
  }

  @Delete(':id/annotations/:aid')
  @Audited('annotation.deleted')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteAnnotation', summary: 'Delete an annotation (same rules as PATCH; applied redactions cannot be deleted)' })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiProblem(400, 401, 403, 404, 409)
  async remove(@Param() p: AnnotationIdParamDto): Promise<void> {
    await this.annotations.remove(p.id, p.aid);
  }
}
