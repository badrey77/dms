import { Controller, Get, Headers, Param, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  DocumentIdParam,
  GetContentQuery,
  GetPageQuery,
  GetThumbnailQuery,
  PageParams,
  PageText,
  RenditionList,
} from '@dms/contracts';
import { AppError, ContentReadService, type StreamedContent } from '@dms/core';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DocumentIdParamDto extends createZodDto(DocumentIdParam) {}
class PageParamsDto extends createZodDto(PageParams) {}
class GetPageQueryDto extends createZodDto(GetPageQuery) {}
class GetThumbnailQueryDto extends createZodDto(GetThumbnailQuery) {}
class GetContentQueryDto extends createZodDto(GetContentQuery) {}
class RenditionListDto extends createZodDto(RenditionList, { codec: true }) {}
class PageTextDto extends createZodDto(PageText, { codec: true }) {}

const IMAGE = {
  content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
} as const;

/**
 * Content read API (T1.28): page images and thumbnails are streamed (`private`, strong ETag = sha256);
 * originals are a 302 to a 60 s presigned URL. Rights are checked by CORE's document access (via PipeAccessPort).
 */
@ApiTags('content')
@Controller(`${API_V1}/documents`)
export class ContentController {
  constructor(private readonly content: ContentReadService) {}

  @Get(':id/pages/:n')
  @ApiOperation({
    operationId: 'getDocumentPage',
    summary: 'Page image (WebP) at a preset size; rendered on first request past the eager window',
  })
  @ApiProduces('image/webp')
  @ApiResponse({ status: 200, description: 'WebP page image', ...IMAGE })
  @ApiResponse({ status: 304, description: 'Not modified (If-None-Match)' })
  @ApiProblem(400, 401, 403, 404, 503)
  async page(
    @Param() p: PageParamsDto,
    @Query() q: GetPageQueryDto,
    @Headers('if-none-match') inm: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.content.page(p.id, p.n, q.size, q.version), inm);
  }

  @Get(':id/thumbnail')
  @ApiOperation({
    operationId: 'getDocumentThumbnail',
    summary: 'Thumbnail of page 1 (WebP, 256 px long edge)',
  })
  @ApiProduces('image/webp')
  @ApiResponse({ status: 200, description: 'WebP thumbnail', ...IMAGE })
  @ApiResponse({ status: 304, description: 'Not modified (If-None-Match)' })
  @ApiProblem(400, 401, 403, 404, 503)
  async thumbnail(
    @Param() p: DocumentIdParamDto,
    @Query() q: GetThumbnailQueryDto,
    @Headers('if-none-match') inm: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    send(res, await this.content.thumbnail(p.id, q.version), inm);
  }

  @Get(':id/content')
  @ApiOperation({
    operationId: 'getDocumentContent',
    summary:
      'Original file: 302 to a 60 s presigned URL (inline needs READ_CONTENT, attachment needs DOWNLOAD)',
  })
  @ApiResponse({
    status: 302,
    description: 'Redirect to the presigned URL',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiProblem(400, 401, 403, 404)
  async original(
    @Param() p: DocumentIdParamDto,
    @Query() q: GetContentQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const url = await this.content.contentUrl(p.id, q.disposition, q.version);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url);
  }

  @Get(':id/renditions')
  @ApiOperation({
    operationId: 'listDocumentRenditions',
    summary: 'Renditions of a version (page images, thumbnails, normalized PDF)',
  })
  @ZodResponse({ status: 200, type: RenditionListDto })
  @ApiProblem(400, 401, 403, 404)
  renditions(
    @Param() p: DocumentIdParamDto,
    @Query() q: GetThumbnailQueryDto,
  ): Promise<RenditionListDto> {
    return this.content.list(p.id, q.version);
  }

  @Get(':id/pages/:n/text')
  @ApiOperation({
    operationId: 'getDocumentPageText',
    summary: 'OCR text and word boxes of a page (Phase B3)',
  })
  @ZodResponse({ status: 200, type: PageTextDto })
  @ApiProblem(400, 401, 403, 404, 501)
  text(@Param() _p: PageParamsDto): Promise<PageTextDto> {
    throw new AppError('NOT_IMPLEMENTED', 'Page text arrives with OCR (Phase B3)');
  }
}

function send(res: Response, content: StreamedContent, ifNoneMatch: string | undefined): void {
  res.setHeader('ETag', content.etag);
  // Rights can change: browsers may keep the bytes briefly, shared caches never.
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (
    ifNoneMatch &&
    ifNoneMatch.split(',').some((t) => t.trim() === content.etag || t.trim() === '*')
  ) {
    content.body.destroy();
    res.status(304).end();
    return;
  }
  res.status(200);
  res.setHeader('Content-Type', content.contentType);
  res.setHeader('Content-Length', String(content.contentLength));
  content.body.on('error', () => res.destroy());
  content.body.pipe(res);
}
