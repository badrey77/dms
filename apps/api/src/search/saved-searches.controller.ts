import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateSavedSearchSchema,
  RunSavedSearchSchema,
  SavedSearchIdParamSchema,
  SavedSearchListQuerySchema,
  SavedSearchListSchema,
  SavedSearchSchema,
  SearchResponseSchema,
  UpdateSavedSearchSchema,
  parseETag,
  toETag,
} from '@dms/contracts';
import { SavedSearchesService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class SavedSearchDto extends createZodDto(SavedSearchSchema, { codec: true }) {}
class SavedSearchListDto extends createZodDto(SavedSearchListSchema, { codec: true }) {}
class SavedSearchListQueryDto extends createZodDto(SavedSearchListQuerySchema) {}
class SavedSearchIdParamDto extends createZodDto(SavedSearchIdParamSchema) {}
class CreateSavedSearchDto extends createZodDto(CreateSavedSearchSchema) {}
class UpdateSavedSearchDto extends createZodDto(UpdateSavedSearchSchema) {}
class RunSavedSearchDto extends createZodDto(RunSavedSearchSchema) {}
class SearchResponseDto extends createZodDto(SearchResponseSchema, { codec: true }) {}

/** Saved searches (T5.05): owner + shares with users and groups; always run with the caller's rights. */
@ApiTags('search')
@Controller(`${API_V1}/saved-searches`)
export class SavedSearchesController {
  constructor(private readonly saved: SavedSearchesService) {}

  @Get()
  @ApiOperation({ operationId: 'listSavedSearches', summary: "The caller's saved searches and those shared with them (scope=all|mine|shared), by name" })
  @ZodResponse({ status: 200, type: SavedSearchListDto })
  @ApiProblem(400, 401)
  list(@Query() q: SavedSearchListQueryDto): Promise<SavedSearchListDto> {
    return this.saved.list(q);
  }

  @Post()
  @Audited('saved_search.created')
  @ApiOperation({ operationId: 'createSavedSearch', summary: 'Save a search (name unique per owner), optionally shared with users and groups' })
  @ZodResponse({ status: 201, type: SavedSearchDto })
  @ApiProblem(400, 401, 409)
  async create(@Body() body: CreateSavedSearchDto, @Res({ passthrough: true }) res: Response): Promise<SavedSearchDto> {
    const r = await this.saved.create(body);
    res.setHeader('ETag', toETag(r.rowVersion));
    res.setHeader('Location', `/${API_V1}/saved-searches/${r.id}`);
    return r;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getSavedSearch', summary: 'A saved search the caller owns or that is shared with them. ETag = row version' })
  @ZodResponse({ status: 200, type: SavedSearchDto })
  @ApiProblem(400, 401, 404)
  async get(@Param() p: SavedSearchIdParamDto, @Res({ passthrough: true }) res: Response): Promise<SavedSearchDto> {
    const r = await this.saved.get(p.id);
    res.setHeader('ETag', toETag(r.rowVersion));
    return r;
  }

  @Patch(':id')
  @Audited('saved_search.updated')
  @ApiOperation({ operationId: 'updateSavedSearch', summary: 'Rename, change the query or the shares (owner only; sharedWith replaces the list)' })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the saved search; 412 when stale' })
  @ZodResponse({ status: 200, type: SavedSearchDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async update(
    @Param() p: SavedSearchIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateSavedSearchDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SavedSearchDto> {
    const r = await this.saved.update(p.id, body, ifMatch ? (parseETag(ifMatch) ?? -1) : null);
    res.setHeader('ETag', toETag(r.rowVersion));
    return r;
  }

  @Delete(':id')
  @Audited('saved_search.deleted')
  @HttpCode(204)
  @ApiOperation({ operationId: 'deleteSavedSearch', summary: 'Delete a saved search (owner only)' })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiProblem(400, 401, 403, 404)
  async remove(@Param() p: SavedSearchIdParamDto): Promise<void> {
    await this.saved.remove(p.id);
  }

  @Post(':id/run')
  @HttpCode(200)
  @Audited('search.executed')
  @ApiOperation({ operationId: 'runSavedSearch', summary: "Run a saved search with the caller's rights (never the owner's)" })
  @ZodResponse({ status: 200, type: SearchResponseDto })
  @ApiProblem(400, 401, 404)
  run(@Param() p: SavedSearchIdParamDto, @Body() body: RunSavedSearchDto): Promise<SearchResponseDto> {
    return this.saved.run(p.id, body);
  }
}
