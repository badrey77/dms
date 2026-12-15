import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  ReindexAcceptedSchema,
  SearchQueryParamsSchema,
  SearchRequestSchema,
  SearchResponseSchema,
  SearchSuggestionsSchema,
  SuggestQuerySchema,
  type SearchQueryParams,
  type SearchRequest,
} from '@dms/contracts';
import { SearchService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class SearchRequestDto extends createZodDto(SearchRequestSchema) {}
class SearchQueryParamsDto extends createZodDto(SearchQueryParamsSchema) {}
class SearchResponseDto extends createZodDto(SearchResponseSchema, { codec: true }) {}
class SuggestQueryDto extends createZodDto(SuggestQuerySchema) {}
class SearchSuggestionsDto extends createZodDto(SearchSuggestionsSchema, { codec: true }) {}
class ReindexAcceptedDto extends createZodDto(ReindexAcceptedSchema, { codec: true }) {}

/** `GET /search` query parameters → the POST body shape. */
export function fromQueryParams(p: SearchQueryParams): SearchRequest {
  const filters: NonNullable<SearchRequest['filters']> = {};
  if (p.template?.length) filters.template = p.template;
  if (p.tag?.length) filters.tag = p.tag;
  if (p.status?.length) filters.status = p.status;
  if (p.author?.length) filters.author = p.author;
  if (p.modified) filters.modified = p.modified;
  return {
    ...(p.q !== undefined ? { q: p.q } : {}),
    ...(p.folderId ? { folderId: p.folderId } : {}),
    ...(Object.keys(filters).length ? { filters } : {}),
    ...(p.fuzzy !== undefined ? { fuzzy: p.fuzzy } : {}),
    ...(p.sort ? { sort: p.sort } : {}),
    ...(p.cursor ? { cursor: p.cursor } : {}),
    ...(p.limit ? { limit: p.limit } : {}),
    ...(p.facets !== undefined ? { facets: p.facets } : {}),
  };
}

/** Search (T5.04): ACL-filtered full text, fields, facets and highlights; suggestions; admin reindex. */
@ApiTags('search')
@Controller(API_V1)
export class SearchController {
  constructor(private readonly search: SearchService) {}

  @Get('search')
  @ApiOperation({
    operationId: 'searchDocuments',
    summary: 'Search documents the caller can read (q: query language; lists comma-separated). Results, total and facets never include unreadable documents',
  })
  @ZodResponse({ status: 200, type: SearchResponseDto })
  @ApiProblem(400, 401, 404)
  get(@Query() q: SearchQueryParamsDto): Promise<SearchResponseDto> {
    return this.search.search(fromQueryParams(q));
  }

  @Post('search')
  @HttpCode(200)
  @Audited('search.executed')
  @ApiOperation({ operationId: 'searchDocumentsPost', summary: 'Search with a JSON body (field facet filters, long queries); same rules as GET /search' })
  @ZodResponse({ status: 200, type: SearchResponseDto })
  @ApiProblem(400, 401, 404)
  post(@Body() body: SearchRequestDto): Promise<SearchResponseDto> {
    return this.search.search(body);
  }

  @Get('search/suggest')
  @ApiOperation({ operationId: 'suggestSearch', summary: 'Autocomplete: field keys, tags, readable document names, or values of field:prefix' })
  @ZodResponse({ status: 200, type: SearchSuggestionsDto })
  @ApiProblem(400, 401)
  suggest(@Query() q: SuggestQueryDto): Promise<SearchSuggestionsDto> {
    return this.search.suggest(q);
  }

  @Post('admin/search/reindex')
  @HttpCode(202)
  @Audited('search.reindex_requested')
  @ApiOperation({ operationId: 'reindexSearch', summary: "Rebuild the tenant's search projection in the background (admin.pipeline)" })
  @ZodResponse({ status: 202, type: ReindexAcceptedDto })
  @ApiProblem(401, 403)
  reindex(): Promise<ReindexAcceptedDto> {
    return this.search.requestReindex();
  }
}
