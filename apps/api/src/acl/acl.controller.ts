import { Body, Controller, Get, Headers, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  AclIdParamSchema,
  CreateNamedAclSchema,
  EffectiveRightsQuerySchema,
  EffectiveRightsSchema,
  IdParamSchema,
  NamedAclListSchema,
  NamedAclSchema,
  PrincipalListSchema,
  PrincipalSearchQuerySchema,
  ResourceAclSchema,
  UpdateNamedAclSchema,
  UpdateResourceAclSchema,
  toETag,
} from '@dms/contracts';
import { PrincipalsService, ResourceAclService, type AclResourceKind } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class ResourceAclDto extends createZodDto(ResourceAclSchema, { codec: true }) {}
class UpdateResourceAclDto extends createZodDto(UpdateResourceAclSchema) {}
class EffectiveRightsDto extends createZodDto(EffectiveRightsSchema, { codec: true }) {}
class EffectiveRightsQueryDto extends createZodDto(EffectiveRightsQuerySchema) {}
class NamedAclDto extends createZodDto(NamedAclSchema, { codec: true }) {}
class NamedAclListDto extends createZodDto(NamedAclListSchema, { codec: true }) {}
class CreateNamedAclDto extends createZodDto(CreateNamedAclSchema) {}
class UpdateNamedAclDto extends createZodDto(UpdateNamedAclSchema) {}
class AclIdParamDto extends createZodDto(AclIdParamSchema) {}
class IdParamDto extends createZodDto(IdParamSchema) {}
class PrincipalListDto extends createZodDto(PrincipalListSchema, { codec: true }) {}
class PrincipalSearchQueryDto extends createZodDto(PrincipalSearchQuerySchema) {}

const IF_MATCH_ACL = { name: 'If-Match', required: true, description: 'ETag of the ACL, W/"<rowVersion>" (from GET …/acl)' };

/** ACL API (T2.04): resource ACLs, inheritance, effective rights, named ACLs, principal picker. */
@ApiTags('acl')
@Controller(API_V1)
export class AclController {
  constructor(
    private readonly acl: ResourceAclService,
    private readonly principals: PrincipalsService,
  ) {}

  @Get('folders/:id/acl')
  @ApiOperation({ operationId: 'getFolderAcl', summary: 'The folder’s ACL (READ_META): entries, inheritance and the caller’s rights; ETag = ACL row version' })
  @ZodResponse({ status: 200, type: ResourceAclDto })
  @ApiProblem(400, 401, 404)
  getFolderAcl(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<ResourceAclDto> {
    return this.read('folder', p.id, res);
  }

  @Put('folders/:id/acl')
  @Audited('acl.changed')
  @ApiOperation({
    operationId: 'putFolderAcl',
    summary: 'Replace the folder’s ACL (MANAGE_ACL): edit entries (breaks inheritance), restore inheritance, or use a named ACL',
  })
  @ApiHeader(IF_MATCH_ACL)
  @ZodResponse({ status: 200, type: ResourceAclDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  putFolderAcl(
    @Param() p: IdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateResourceAclDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ResourceAclDto> {
    return this.write('folder', p.id, ifMatch, body, res);
  }

  @Get('folders/:id/effective-rights')
  @ApiOperation({ operationId: 'getFolderEffectiveRights', summary: 'Effective rights on the folder of the caller, or (MANAGE_ACL) of another principal' })
  @ZodResponse({ status: 200, type: EffectiveRightsDto })
  @ApiProblem(400, 401, 403, 404)
  folderEffective(@Param() p: IdParamDto, @Query() q: EffectiveRightsQueryDto): Promise<EffectiveRightsDto> {
    return this.acl.effectiveRights('folder', p.id, q);
  }

  @Get('documents/:id/acl')
  @ApiOperation({ operationId: 'getDocumentAcl', summary: 'The document’s ACL (READ_META); ETag = ACL row version' })
  @ZodResponse({ status: 200, type: ResourceAclDto })
  @ApiProblem(400, 401, 404)
  getDocumentAcl(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<ResourceAclDto> {
    return this.read('document', p.id, res);
  }

  @Put('documents/:id/acl')
  @Audited('acl.changed')
  @ApiOperation({ operationId: 'putDocumentAcl', summary: 'Replace the document’s ACL (MANAGE_ACL): entries, inherit from the folder, or a named ACL' })
  @ApiHeader(IF_MATCH_ACL)
  @ZodResponse({ status: 200, type: ResourceAclDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  putDocumentAcl(
    @Param() p: IdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateResourceAclDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ResourceAclDto> {
    return this.write('document', p.id, ifMatch, body, res);
  }

  @Get('documents/:id/effective-rights')
  @ApiOperation({ operationId: 'getDocumentEffectiveRights', summary: 'Effective rights on the document (ACL + overlays) of the caller, or (MANAGE_ACL) of another principal' })
  @ZodResponse({ status: 200, type: EffectiveRightsDto })
  @ApiProblem(400, 401, 403, 404)
  documentEffective(@Param() p: IdParamDto, @Query() q: EffectiveRightsQueryDto): Promise<EffectiveRightsDto> {
    return this.acl.effectiveRights('document', p.id, q);
  }

  @Get('principals')
  @ApiOperation({ operationId: 'searchPrincipals', summary: 'Users, groups, roles and "All users" matching q (ACL editor picker)' })
  @ZodResponse({ status: 200, type: PrincipalListDto })
  @ApiProblem(400, 401)
  async searchPrincipals(@Query() q: PrincipalSearchQueryDto): Promise<PrincipalListDto> {
    return { items: await this.principals.search(q.q, q.types, q.limit) };
  }

  @Get('acls')
  @ApiOperation({ operationId: 'listNamedAcls', summary: 'Named (shared) ACLs with usage counts' })
  @ZodResponse({ status: 200, type: NamedAclListDto })
  @ApiProblem(401)
  listNamed(): Promise<NamedAclListDto> {
    return this.acl.listNamed();
  }

  @Post('acls')
  @Audited('acl.named_created')
  @ApiOperation({ operationId: 'createNamedAcl', summary: 'Create a named ACL (admin.acls)' })
  @ZodResponse({ status: 201, type: NamedAclDto })
  @ApiProblem(400, 401, 403, 409)
  async createNamed(@Body() body: CreateNamedAclDto, @Res({ passthrough: true }) res: Response): Promise<NamedAclDto> {
    const a = await this.acl.createNamed(body);
    res.setHeader('ETag', toETag(a.rowVersion));
    res.setHeader('Location', `/${API_V1}/acls/${a.id}`);
    return a;
  }

  @Get('acls/:id')
  @ApiOperation({ operationId: 'getNamedAcl', summary: 'A named ACL; ETag = row version' })
  @ZodResponse({ status: 200, type: NamedAclDto })
  @ApiProblem(400, 401, 404)
  async getNamed(@Param() p: AclIdParamDto, @Res({ passthrough: true }) res: Response): Promise<NamedAclDto> {
    const a = await this.acl.getNamed(p.id);
    res.setHeader('ETag', toETag(a.rowVersion));
    return a;
  }

  @Patch('acls/:id')
  @Audited('acl.named_updated')
  @ApiOperation({ operationId: 'updateNamedAcl', summary: 'Rename a named ACL or replace its entries (admin.acls; If-Match required)' })
  @ApiHeader({ name: 'If-Match', required: true, description: 'ETag of the ACL, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: NamedAclDto })
  @ApiProblem(400, 401, 403, 404, 409, 412, 428)
  async updateNamed(
    @Param() p: AclIdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateNamedAclDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<NamedAclDto> {
    const a = await this.acl.updateNamed(p.id, ifMatch, body);
    res.setHeader('ETag', toETag(a.rowVersion));
    return a;
  }

  private async read(kind: AclResourceKind, id: string, res: Response): Promise<ResourceAclDto> {
    const a = await this.acl.get(kind, id);
    res.setHeader('ETag', toETag(a.rowVersion));
    return a;
  }

  private async write(kind: AclResourceKind, id: string, ifMatch: string | undefined, body: UpdateResourceAclDto, res: Response): Promise<ResourceAclDto> {
    const a = await this.acl.update(kind, id, ifMatch, body);
    res.setHeader('ETag', toETag(a.rowVersion));
    return a;
  }
}
