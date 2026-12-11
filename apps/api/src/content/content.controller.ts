import { Controller, Get, Header, Headers, Param, Query, Res } from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
  type ApiResponseOptions,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  DocumentIdParam,
  GetContentQuery,
  GetPageQuery,
  GetPageTextQuery,
  GetRenditionQuery,
  GetThumbnailQuery,
  PageParams,
  PageText,
  RenditionKindParams,
  RenditionList,
} from '@dms/contracts';
import {
  ContentReadService,
  contentDisposition,
  type RangedContent,
  type StreamedContent,
} from '@dms/core';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class DocumentIdParamDto extends createZodDto(DocumentIdParam) {}
class PageParamsDto extends createZodDto(PageParams) {}
class GetPageQueryDto extends createZodDto(GetPageQuery) {}
class GetThumbnailQueryDto extends createZodDto(GetThumbnailQuery) {}
class GetContentQueryDto extends createZodDto(GetContentQuery) {}
class RenditionListDto extends createZodDto(RenditionList, { codec: true }) {}
class PageTextDto extends createZodDto(PageText, { codec: true }) {}
class GetPageTextQueryDto extends createZodDto(GetPageTextQuery) {}
class RenditionKindParamsDto extends createZodDto(RenditionKindParams) {}
class GetRenditionQueryDto extends createZodDto(GetRenditionQuery) {}

const IMAGE = {
  content: { 'image/webp': { schema: { type: 'string', format: 'binary' } } },
} as const;

const RANGE_HEADERS = {
  'Accept-Ranges': { schema: { type: 'string', enum: ['bytes'] } },
  'Content-Length': { schema: { type: 'integer' } },
  ETag: { schema: { type: 'string' }, description: 'Strong validator: the quoted sha256 of the bytes' },
  'Content-Disposition': { schema: { type: 'string' } },
};

/** The 200 / 206 / 416 responses of a ranged stream (RFC 9110 §14). */
function rangeResponses(contentType: string): ApiResponseOptions[] {
  const content = { [contentType]: { schema: { type: 'string', format: 'binary' } } };
  return [
    {
      status: 200,
      description: 'The whole file (no Range header, or an If-Range that no longer matches)',
      headers: RANGE_HEADERS,
      content,
    },
    {
      status: 206,
      description: 'One byte range (`Range: bytes=start-end`)',
      headers: {
        ...RANGE_HEADERS,
        'Content-Range': { schema: { type: 'string' }, description: '`bytes start-end/size`' },
      },
      content,
    },
    {
      status: 416,
      description: 'Range not satisfiable (`Content-Range: bytes */size`)',
      headers: { 'Content-Range': { schema: { type: 'string' } } },
    },
  ];
}
const [ORIGINAL_200, ORIGINAL_206, RANGE_416] = rangeResponses('application/octet-stream');
const [PDF_200, PDF_206] = rangeResponses('application/pdf');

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
      'Original file. disposition=inline (READ_CONTENT): streamed with HTTP Range support for pdf.js (200/206/416). ' +
      'disposition=attachment (DOWNLOAD, the default): 302 to a 60 s presigned URL. Both are audited.',
  })
  @ApiHeader({ name: 'Range', required: false, description: 'inline only: `bytes=start-end`, one range' })
  @ApiHeader({ name: 'If-Range', required: false, description: 'inline only: the ETag the client holds' })
  @ApiProduces('application/octet-stream', 'application/pdf')
  @ApiResponse(ORIGINAL_200!)
  @ApiResponse(ORIGINAL_206!)
  @ApiResponse(RANGE_416!)
  @ApiResponse({
    status: 302,
    description: 'disposition=attachment: redirect to the presigned URL',
    headers: { Location: { schema: { type: 'string', format: 'uri' } } },
  })
  @ApiProblem(400, 401, 403, 404)
  async original(
    @Param() p: DocumentIdParamDto,
    @Query() q: GetContentQueryDto,
    @Headers('range') range: string | undefined,
    @Headers('if-range') ifRange: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    if (q.disposition === 'inline') {
      sendRanged(res, await this.content.inline(p.id, range, ifRange, q.version));
      return;
    }
    const url = await this.content.contentUrl(p.id, q.disposition, q.version);
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url);
  }

  @Get(':id/renditions/:kind')
  @ApiOperation({
    operationId: 'getDocumentRendition',
    summary:
      'A document-level rendition streamed with HTTP Range support: normalized_pdf is the PDF pdf.js reads ' +
      '(the converted PDF of an image; the original of a PDF). 404 when the version has none',
  })
  @ApiHeader({ name: 'Range', required: false, description: '`bytes=start-end`, one range' })
  @ApiHeader({ name: 'If-Range', required: false, description: 'The ETag the client holds' })
  @ApiProduces('application/pdf')
  @ApiResponse(PDF_200!)
  @ApiResponse(PDF_206!)
  @ApiResponse(RANGE_416!)
  @ApiProblem(400, 401, 403, 404)
  async rendition(
    @Param() p: RenditionKindParamsDto,
    @Query() q: GetRenditionQueryDto,
    @Headers('range') range: string | undefined,
    @Headers('if-range') ifRange: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    sendRanged(res, await this.content.renditionContent(p.id, p.kind, range, ifRange, q.version));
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
    summary:
      'Text and word boxes of a page (normalised 0..1 to the displayed page, origin top-left). Text layer ' +
      'today (source=text_layer), OCR later. 503 while the document has no pages yet',
  })
  @Header('Cache-Control', 'private, max-age=300')
  @ZodResponse({ status: 200, type: PageTextDto })
  @ApiProblem(400, 401, 403, 404, 503)
  text(@Param() p: PageParamsDto, @Query() q: GetPageTextQueryDto): Promise<PageTextDto> {
    return this.content.pageText(p.id, p.n, q.version);
  }
}

/** Headers pdf.js needs to use range requests, readable from script on a cross-origin deployment too. */
const EXPOSED = 'Accept-Ranges, Content-Range, Content-Length, Content-Encoding, ETag, Content-Disposition';

function sendRanged(res: Response, content: RangedContent): void {
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Expose-Headers', EXPOSED);
  res.setHeader('ETag', content.etag);
  // Rights can change: browsers may keep the bytes briefly, shared caches never. No transform: a compressing
  // proxy would break byte ranges (pdf.js turns ranges off when it sees Content-Encoding).
  res.setHeader('Cache-Control', 'private, max-age=300, no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (content.status === 416) {
    res.status(416);
    res.setHeader('Content-Range', `bytes */${content.size}`);
    res.end();
    return;
  }
  res.status(content.status);
  res.setHeader('Content-Type', content.contentType);
  res.setHeader('Content-Length', String(content.contentLength));
  res.setHeader('Content-Disposition', contentDisposition('inline', content.filename));
  if (content.range)
    res.setHeader('Content-Range', `bytes ${content.range.start}-${content.range.end}/${content.size}`);
  const body = content.body!;
  // pdf.js aborts the first (whole-file) request once it knows ranges work: stop reading from storage too.
  res.on('close', () => body.destroy());
  body.on('error', () => res.destroy());
  body.pipe(res);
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
