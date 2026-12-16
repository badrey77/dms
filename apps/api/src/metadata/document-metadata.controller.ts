import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  DocumentVersionParamSchema,
  VersionMetadataSchema,
  ChangeTemplateSchema,
  CreateDocumentLinkSchema,
  DocumentIdParamSchema,
  DocumentLinkParamSchema,
  DocumentLinkSchema,
  DocumentLinksSchema,
  DocumentMetadataSchema,
  DocumentTagsSchema,
  MetadataHistoryPageSchema,
  MetadataHistoryQuerySchema,
  SetDocumentTagsSchema,
  UpdateMetadataSchema,
  toETag,
} from '@dms/contracts';
import { DocumentLinksService, MetadataService, TagsService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class DocumentMetadataDto extends createZodDto(DocumentMetadataSchema, { codec: true }) {}
class UpdateMetadataDto extends createZodDto(UpdateMetadataSchema) {}
class ChangeTemplateDto extends createZodDto(ChangeTemplateSchema) {}
class MetadataHistoryPageDto extends createZodDto(MetadataHistoryPageSchema, { codec: true }) {}
class MetadataHistoryQueryDto extends createZodDto(MetadataHistoryQuerySchema) {}
class SetDocumentTagsDto extends createZodDto(SetDocumentTagsSchema) {}
class DocumentTagsDto extends createZodDto(DocumentTagsSchema, { codec: true }) {}
class DocumentLinksDto extends createZodDto(DocumentLinksSchema, { codec: true }) {}
class DocumentLinkDto extends createZodDto(DocumentLinkSchema, { codec: true }) {}
class CreateDocumentLinkDto extends createZodDto(CreateDocumentLinkSchema) {}
class VersionMetadataDto extends createZodDto(VersionMetadataSchema, { codec: true }) {}
class DocumentVersionParamDto extends createZodDto(DocumentVersionParamSchema) {}
class DocumentIdParamDto extends createZodDto(DocumentIdParamSchema) {}
class DocumentLinkParamDto extends createZodDto(DocumentLinkParamSchema) {}

const IF_MATCH = { name: 'If-Match', required: true, description: 'ETag of the metadata, W/"<metadataVersion>"' };

/** A document's metadata (T4.02), tags (T4.03), links (T4.04) and metadata history (T4.05). */
@ApiTags('documents')
@Controller(`${API_V1}/documents`)
export class DocumentMetadataController {
  constructor(
    private readonly metadata: MetadataService,
    private readonly tags: TagsService,
    private readonly links: DocumentLinksService,
  ) {}

  @Get(':id/metadata')
  @ApiOperation({ operationId: 'getDocumentMetadata', summary: 'Template, field values, tags; ETag = metadataVersion (READ_META)' })
  @ZodResponse({ status: 200, type: DocumentMetadataDto })
  @ApiProblem(400, 401, 404)
  async get(@Param() p: DocumentIdParamDto, @Res({ passthrough: true }) res: Response): Promise<DocumentMetadataDto> {
    const r = await this.metadata.get(p.id);
    res.setHeader('ETag', toETag(r.etag));
    return r.metadata;
  }

  @Put(':id/metadata')
  @Audited('document.metadata_updated')
  @ApiOperation({
    operationId: 'updateDocumentMetadata',
    summary: 'Replace the field values (whole set; EDIT_META, If-Match). 422 METADATA_INVALID with errors per field',
  })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: DocumentMetadataDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422, 428)
  async update(
    @Param() p: DocumentIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateMetadataDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentMetadataDto> {
    const r = await this.metadata.update(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.metadata;
  }

  @Put(':id/template')
  @Audited('document.template_changed')
  @ApiOperation({
    operationId: 'changeDocumentTemplate',
    summary: 'Set, change or remove the template, moving values by mapping (EDIT_META, If-Match = metadata ETag)',
  })
  @ApiHeader(IF_MATCH)
  @ZodResponse({ status: 200, type: DocumentMetadataDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 422, 428)
  async changeTemplate(
    @Param() p: DocumentIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: ChangeTemplateDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DocumentMetadataDto> {
    const r = await this.metadata.changeTemplate(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.metadata;
  }

  @Get(':id/versions/:n/metadata')
  @ApiOperation({
    operationId: 'getDocumentVersionMetadata',
    summary: 'Metadata as it was when version v was created, rebuilt from the audit history (READ_META). For version compare; no ETag',
  })
  @ZodResponse({ status: 200, type: VersionMetadataDto })
  @ApiProblem(400, 401, 404)
  versionMetadata(@Param() p: DocumentVersionParamDto): Promise<VersionMetadataDto> {
    return this.metadata.atVersion(p.id, p.n);
  }

  @Get(':id/metadata/history')
  @ApiOperation({ operationId: 'getDocumentMetadataHistory', summary: 'Metadata, template and tag changes with before/after, who and when (from the audit log)' })
  @ZodResponse({ status: 200, type: MetadataHistoryPageDto })
  @ApiProblem(400, 401, 404)
  history(@Param() p: DocumentIdParamDto, @Query() q: MetadataHistoryQueryDto): Promise<MetadataHistoryPageDto> {
    return this.metadata.history(p.id, q);
  }

  @Put(':id/tags')
  @Audited('document.tags_changed')
  @ApiOperation({ operationId: 'setDocumentTags', summary: 'Replace the tags (names; unknown names are created) (EDIT_META)' })
  @ZodResponse({ status: 200, type: DocumentTagsDto })
  @ApiProblem(400, 401, 403, 404, 409)
  setTags(@Param() p: DocumentIdParamDto, @Body() body: SetDocumentTagsDto): Promise<DocumentTagsDto> {
    return this.tags.setDocumentTags(p.id, body.tags);
  }

  @Get(':id/links')
  @ApiOperation({ operationId: 'listDocumentLinks', summary: 'Links whose other end the caller can read (hidden ends are left out)' })
  @ZodResponse({ status: 200, type: DocumentLinksDto })
  @ApiProblem(400, 401, 404)
  listLinks(@Param() p: DocumentIdParamDto): Promise<DocumentLinksDto> {
    return this.links.list(p.id);
  }

  @Post(':id/links')
  @Audited('document.link_added')
  @ApiOperation({ operationId: 'createDocumentLink', summary: 'Link to another document (EDIT_META here, READ_META on the target; 404 when it is hidden)' })
  @ZodResponse({ status: 201, type: DocumentLinkDto })
  @ApiProblem(400, 401, 403, 404, 409)
  createLink(@Param() p: DocumentIdParamDto, @Body() body: CreateDocumentLinkDto): Promise<DocumentLinkDto> {
    return this.links.create(p.id, body);
  }

  @Delete(':id/links/:linkId')
  @Audited('document.link_removed')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteDocumentLink', summary: 'Remove a link of this document (EDIT_META; its other end must be readable)' })
  @ApiResponse({ status: 204, description: 'Removed' })
  @ApiProblem(400, 401, 403, 404, 409)
  async deleteLink(@Param() p: DocumentLinkParamDto): Promise<void> {
    await this.links.remove(p.id, p.linkId);
  }
}
