import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiNoContentResponse, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import {
  AdminUserPageSchema,
  AdminUserSchema,
  CreateGroupSchema,
  CreateRoleSchema,
  GroupDetailSchema,
  GroupListQuerySchema,
  GroupPageSchema,
  GroupSchema,
  IdParamSchema,
  PermissionListSchema,
  RoleListSchema,
  RoleSchema,
  SetGroupMembersSchema,
  SetUserRolesSchema,
  UpdateGroupSchema,
  UpdateRoleSchema,
  UpdateUserSchema,
  UserListQuerySchema,
  toETag,
} from '@dms/contracts';
import { IdentityAdminService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { API_V1 } from '../http/routes.js';
import { ApiProblem } from '../http/openapi.decorators.js';

class AdminUserDto extends createZodDto(AdminUserSchema, { codec: true }) {}
class AdminUserPageDto extends createZodDto(AdminUserPageSchema, { codec: true }) {}
class UserListQueryDto extends createZodDto(UserListQuerySchema) {}
class UpdateUserDto extends createZodDto(UpdateUserSchema) {}
class SetUserRolesDto extends createZodDto(SetUserRolesSchema) {}
class GroupDto extends createZodDto(GroupSchema, { codec: true }) {}
class GroupDetailDto extends createZodDto(GroupDetailSchema, { codec: true }) {}
class GroupPageDto extends createZodDto(GroupPageSchema, { codec: true }) {}
class GroupListQueryDto extends createZodDto(GroupListQuerySchema) {}
class CreateGroupDto extends createZodDto(CreateGroupSchema) {}
class UpdateGroupDto extends createZodDto(UpdateGroupSchema) {}
class SetGroupMembersDto extends createZodDto(SetGroupMembersSchema) {}
class RoleDto extends createZodDto(RoleSchema, { codec: true }) {}
class RoleListDto extends createZodDto(RoleListSchema, { codec: true }) {}
class CreateRoleDto extends createZodDto(CreateRoleSchema) {}
class UpdateRoleDto extends createZodDto(UpdateRoleSchema) {}
class PermissionListDto extends createZodDto(PermissionListSchema, { codec: true }) {}
class IdParamDto extends createZodDto(IdParamSchema) {}

/** Identity administration (T2.05): users (admin.users), groups (admin.users), roles (admin.roles). */
@ApiTags('admin')
@Controller(API_V1)
export class IdentityAdminController {
  constructor(private readonly admin: IdentityAdminService) {}

  // ---- users ----

  @Get('users')
  @ApiOperation({ operationId: 'listUsers', summary: 'Users of the tenant with groups, roles and status (admin.users)' })
  @ZodResponse({ status: 200, type: AdminUserPageDto })
  @ApiProblem(400, 401, 403)
  listUsers(@Query() q: UserListQueryDto): Promise<AdminUserPageDto> {
    return this.admin.listUsers(q);
  }

  @Get('users/:id')
  @ApiOperation({ operationId: 'getUser', summary: 'A user with groups, roles and permissions (admin.users); ETag = row version' })
  @ZodResponse({ status: 200, type: AdminUserDto })
  @ApiProblem(400, 401, 403, 404)
  async getUser(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<AdminUserDto> {
    const u = await this.admin.getUser(p.id);
    res.setHeader('ETag', toETag(u.rowVersion));
    return u;
  }

  @Patch('users/:id')
  @Audited('user.status_changed')
  @ApiOperation({ operationId: 'updateUser', summary: 'Deactivate or reactivate a user (admin.users; not yourself, not the last admin)' })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the user, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: AdminUserDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  async updateUser(
    @Param() p: IdParamDto,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: UpdateUserDto,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AdminUserDto> {
    const u = await this.admin.setUserStatus(p.id, body.status, ifMatch);
    res.setHeader('ETag', toETag(u.rowVersion));
    return u;
  }

  @Put('users/:id/roles')
  @Audited('user.roles_changed')
  @ApiOperation({ operationId: 'setUserRoles', summary: 'Replace the roles of a user (admin.users; the last admin keeps the admin role)' })
  @ZodResponse({ status: 200, type: AdminUserDto })
  @ApiProblem(400, 401, 403, 404, 409)
  setUserRoles(@Param() p: IdParamDto, @Body() body: SetUserRolesDto): Promise<AdminUserDto> {
    return this.admin.setUserRoles(p.id, body.roleIds);
  }

  // ---- groups ----

  @Get('groups')
  @ApiOperation({ operationId: 'listGroups', summary: 'Groups (local and from the identity provider) with member counts (admin.users)' })
  @ZodResponse({ status: 200, type: GroupPageDto })
  @ApiProblem(400, 401, 403)
  listGroups(@Query() q: GroupListQueryDto): Promise<GroupPageDto> {
    return this.admin.listGroups(q);
  }

  @Post('groups')
  @Audited('group.created')
  @ApiOperation({ operationId: 'createGroup', summary: 'Create a local group (admin.users)' })
  @ZodResponse({ status: 201, type: GroupDto })
  @ApiProblem(400, 401, 403, 409)
  async createGroup(@Body() body: CreateGroupDto, @Res({ passthrough: true }) res: Response): Promise<GroupDto> {
    const g = await this.admin.createGroup(body);
    res.setHeader('Location', `/${API_V1}/groups/${g.id}`);
    return g;
  }

  @Get('groups/:id')
  @ApiOperation({ operationId: 'getGroup', summary: 'A group with its members (admin.users)' })
  @ZodResponse({ status: 200, type: GroupDetailDto })
  @ApiProblem(400, 401, 403, 404)
  getGroup(@Param() p: IdParamDto): Promise<GroupDetailDto> {
    return this.admin.getGroup(p.id);
  }

  @Patch('groups/:id')
  @Audited('group.updated')
  @ApiOperation({ operationId: 'updateGroup', summary: 'Rename or describe a local group (admin.users; IdP groups are read-only)' })
  @ZodResponse({ status: 200, type: GroupDto })
  @ApiProblem(400, 401, 403, 404, 409)
  updateGroup(@Param() p: IdParamDto, @Body() body: UpdateGroupDto): Promise<GroupDto> {
    return this.admin.updateGroup(p.id, body);
  }

  @Delete('groups/:id')
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'Deleted' })
  @Audited('group.deleted')
  @ApiOperation({ operationId: 'deleteGroup', summary: 'Delete a local group and its ACL entries (admin.users)' })
  @ApiProblem(400, 401, 403, 404, 409)
  async deleteGroup(@Param() p: IdParamDto): Promise<void> {
    await this.admin.deleteGroup(p.id);
  }

  @Put('groups/:id/members')
  @Audited('group.members_changed')
  @ApiOperation({ operationId: 'setGroupMembers', summary: 'Replace the members of a local group (admin.users)' })
  @ZodResponse({ status: 200, type: GroupDetailDto })
  @ApiProblem(400, 401, 403, 404, 409)
  setGroupMembers(@Param() p: IdParamDto, @Body() body: SetGroupMembersDto): Promise<GroupDetailDto> {
    return this.admin.setGroupMembers(p.id, body.userIds);
  }

  // ---- roles & permissions ----

  @Get('roles')
  @ApiOperation({ operationId: 'listRoles', summary: 'System and custom roles with their permissions (admin.users or admin.roles)' })
  @ZodResponse({ status: 200, type: RoleListDto })
  @ApiProblem(401, 403)
  listRoles(): Promise<RoleListDto> {
    return this.admin.listRoles();
  }

  @Post('roles')
  @Audited('role.created')
  @ApiOperation({ operationId: 'createRole', summary: 'Create a custom role (admin.roles)' })
  @ZodResponse({ status: 201, type: RoleDto })
  @ApiProblem(400, 401, 403, 409)
  async createRole(@Body() body: CreateRoleDto, @Res({ passthrough: true }) res: Response): Promise<RoleDto> {
    const r = await this.admin.createRole(body);
    res.setHeader('Location', `/${API_V1}/roles/${r.id}`);
    return r;
  }

  @Get('roles/:id')
  @ApiOperation({ operationId: 'getRole', summary: 'A role (admin.users or admin.roles); ETag = row version' })
  @ZodResponse({ status: 200, type: RoleDto })
  @ApiProblem(400, 401, 403, 404)
  async getRole(@Param() p: IdParamDto, @Res({ passthrough: true }) res: Response): Promise<RoleDto> {
    const r = await this.admin.getRole(p.id);
    res.setHeader('ETag', toETag(r.rowVersion));
    return r;
  }

  @Patch('roles/:id')
  @Audited('role.updated')
  @ApiOperation({ operationId: 'updateRole', summary: 'Rename a role or change a custom role’s permissions (admin.roles)' })
  @ApiHeader({ name: 'If-Match', required: false, description: 'ETag of the role, W/"<rowVersion>"' })
  @ZodResponse({ status: 200, type: RoleDto })
  @ApiProblem(400, 401, 403, 404, 409, 412)
  updateRole(@Param() p: IdParamDto, @Headers('if-match') ifMatch: string | undefined, @Body() body: UpdateRoleDto): Promise<RoleDto> {
    return this.admin.updateRole(p.id, body, ifMatch);
  }

  @Delete('roles/:id')
  @HttpCode(204)
  @ApiNoContentResponse({ description: 'Deleted' })
  @Audited('role.deleted')
  @ApiOperation({ operationId: 'deleteRole', summary: 'Delete a custom role and its ACL entries (admin.roles; system roles: 409)' })
  @ApiProblem(400, 401, 403, 404, 409)
  async deleteRole(@Param() p: IdParamDto): Promise<void> {
    await this.admin.deleteRole(p.id);
  }

  @Get('permissions')
  @ApiOperation({ operationId: 'listPermissions', summary: 'The permission catalogue (D-16)' })
  @ZodResponse({ status: 200, type: PermissionListDto })
  @ApiProblem(401)
  listPermissions(): PermissionListDto {
    return this.admin.permissions();
  }
}
