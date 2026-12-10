import { Body, Controller, Get, Headers, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateFolderSchema,
  FolderChildrenPageSchema,
  FolderChildrenQuerySchema,
  FolderIdParamSchema,
  FolderSchema,
  FolderWithAncestorsSchema,
  UpdateFolderSchema,
  toETag,
} from '@dms/contracts';
import { FoldersService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class FolderDto extends createZodDto(FolderSchema, { codec: true }) {}
class FolderWithAncestorsDto extends createZodDto(FolderWithAncestorsSchema, { codec: true }) {}
class FolderChildrenPageDto extends createZodDto(FolderChildrenPageSchema, { codec: true }) {}
class FolderChildrenQueryDto extends createZodDto(FolderChildrenQuerySchema) {}
class FolderIdParamDto extends createZodDto(FolderIdParamSchema) {}
class CreateFolderDto extends createZodDto(CreateFolderSchema) {}
class UpdateFolderDto extends createZodDto(UpdateFolderSchema) {}

/** Folders: read slice (T0.09), create and rename (T1.05), children with documents (T1.07). */
@ApiTags('folders')
@Controller(`${API_V1}/folders`)
export class FoldersController {
  constructor(private readonly folders: FoldersService) {}

  @Get('root')
  @ApiOperation({ operationId: 'getRootFolder', summary: 'The tenant root folder (named after the tenant)' })
  @ZodResponse({ status: 200, type: FolderDto })
  @ApiProblem(401, 404)
  async root(@Res({ passthrough: true }) res: Response): Promise<FolderDto> {
    const f = await this.folders.getRoot();
    res.setHeader('ETag', toETag(f.rowVersion));
    return f;
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getFolder', summary: 'A folder with its ancestors (root first); ETag = its row version' })
  @ZodResponse({ status: 200, type: FolderWithAncestorsDto })
  @ApiProblem(400, 401, 404)
  async get(@Param() p: FolderIdParamDto, @Res({ passthrough: true }) res: Response): Promise<FolderWithAncestorsDto> {
    const f = await this.folders.getWithAncestors(p.id);
    res.setHeader('ETag', toETag(f.rowVersion));
    return f;
  }

  @Get(':id/children')
  @ApiOperation({
    operationId: 'listFolderChildren',
    summary: 'Folders then documents in a folder, by name; cursor paginated; each row carries rights (documents: status, lock…)',
  })
  @ZodResponse({ status: 200, type: FolderChildrenPageDto })
  @ApiProblem(400, 401, 404)
  children(@Param() p: FolderIdParamDto, @Query() q: FolderChildrenQueryDto): Promise<FolderChildrenPageDto> {
    return this.folders.children(p.id, q);
  }

  @Post()
  @Audited('folder.created')
  @ApiOperation({ operationId: 'createFolder', summary: 'Create a folder (CREATE on the parent); 409 NAME_CONFLICT' })
  @ZodResponse({ status: 201, type: FolderDto })
  @ApiProblem(400, 401, 403, 404, 409)
  async create(@Body() body: CreateFolderDto, @Res({ passthrough: true }) res: Response): Promise<FolderDto> {
    const r = await this.folders.create(body);
    res.setHeader('ETag', toETag(r.etag));
    res.setHeader('Location', `/${API_V1}/folders/${r.folder.id}`);
    return r.folder;
  }

  @Patch(':id')
  @Audited('folder.renamed')
  @ApiOperation({ operationId: 'renameFolder', summary: 'Rename a folder (EDIT_META; If-Match required; 409 NAME_CONFLICT)' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the folder, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: FolderDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async update(
    @Param() p: FolderIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateFolderDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<FolderDto> {
    const r = await this.folders.rename(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(r.etag));
    return r.folder;
  }
}
