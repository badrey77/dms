import { Body, Controller, Get, Headers, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  CreateFolderSchema,
  FolderChildrenPageSchema,
  FolderChildrenQuerySchema,
  FolderIdParamSchema,
  FolderSchema,
  FolderWithAncestorsSchema,
  UpdateFolderSchema,
} from '@dms/contracts';
import { AppError, FoldersService } from '@dms/core';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class FolderDto extends createZodDto(FolderSchema, { codec: true }) {}
class FolderWithAncestorsDto extends createZodDto(FolderWithAncestorsSchema, { codec: true }) {}
class FolderChildrenPageDto extends createZodDto(FolderChildrenPageSchema, { codec: true }) {}
class FolderChildrenQueryDto extends createZodDto(FolderChildrenQuerySchema) {}
class FolderIdParamDto extends createZodDto(FolderIdParamSchema) {}
class CreateFolderDto extends createZodDto(CreateFolderSchema) {}
class UpdateFolderDto extends createZodDto(UpdateFolderSchema) {}

/** Folder read slice (T0.09). Create/rename are Phase 1 stubs (T0.11 → T1.05). */
@ApiTags('folders')
@Controller(`${API_V1}/folders`)
export class FoldersController {
  constructor(private readonly folders: FoldersService) {}

  @Get('root')
  @ApiOperation({ operationId: 'getRootFolder', summary: 'The tenant root folder (named after the tenant)' })
  @ZodResponse({ status: 200, type: FolderDto })
  @ApiProblem(401, 404)
  root(): Promise<FolderDto> {
    return this.folders.getRoot();
  }

  @Get(':id')
  @ApiOperation({ operationId: 'getFolder', summary: 'A folder with its ancestors (root first)' })
  @ZodResponse({ status: 200, type: FolderWithAncestorsDto })
  @ApiProblem(400, 401, 404)
  get(@Param() p: FolderIdParamDto): Promise<FolderWithAncestorsDto> {
    return this.folders.getWithAncestors(p.id);
  }

  @Get(':id/children')
  @ApiOperation({ operationId: 'listFolderChildren', summary: 'Folders then documents in a folder, by name; cursor paginated' })
  @ZodResponse({ status: 200, type: FolderChildrenPageDto })
  @ApiProblem(400, 401, 404)
  children(@Param() p: FolderIdParamDto, @Query() q: FolderChildrenQueryDto): Promise<FolderChildrenPageDto> {
    return this.folders.children(p.id, q);
  }

  @Post()
  @ApiOperation({ operationId: 'createFolder', summary: 'Create a folder (Phase 1, T1.05)' })
  @ZodResponse({ status: 201, type: FolderDto })
  @ApiProblem(400, 401, 404, 409, 501)
  create(@Body() _body: CreateFolderDto): Promise<FolderDto> {
    throw new AppError('NOT_IMPLEMENTED', 'POST /folders arrives in Phase 1 (T1.05)');
  }

  @Patch(':id')
  @ApiOperation({ operationId: 'renameFolder', summary: 'Rename a folder (Phase 1, T1.05; If-Match required)' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the folder, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: FolderDto })
  @ApiProblem(400, 401, 404, 409, 412, 428, 501)
  update(@Param() _p: FolderIdParamDto, @Headers('if-match') _ifMatch: string | undefined, @Body() _body: UpdateFolderDto): Promise<FolderDto> {
    throw new AppError('NOT_IMPLEMENTED', 'PATCH /folders/{id} arrives in Phase 1 (T1.05)');
  }
}
