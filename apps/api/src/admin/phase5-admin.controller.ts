import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ZodResponse, createZodDto } from 'nestjs-zod';
import { AdminFolderTreeSchema, IdParamSchema, InvitationSchema, InviteUserSchema, ResourceAclSchema, TakeOwnershipSchema } from '@dms/contracts';
import { InvitationsService, ResourceAclService } from '@dms/core';
import { Audited } from '../http/audited.js';
import { ApiProblem } from '../http/openapi.decorators.js';
import { API_V1 } from '../http/routes.js';

class InviteUserDto extends createZodDto(InviteUserSchema) {}
class InvitationDto extends createZodDto(InvitationSchema, { codec: true }) {}
class AdminFolderTreeDto extends createZodDto(AdminFolderTreeSchema, { codec: true }) {}
class TakeOwnershipDto extends createZodDto(TakeOwnershipSchema) {}
class ResourceAclDto extends createZodDto(ResourceAclSchema, { codec: true }) {}
class IdParamDto extends createZodDto(IdParamSchema) {}

/** Invite a user (T5.07) and the admin folder tree with take-ownership (T5.08). */
@ApiTags('admin')
@Controller(API_V1)
export class Phase5AdminController {
  constructor(
    private readonly invitations: InvitationsService,
    private readonly acls: ResourceAclService,
  ) {}

  @Post('users/invitations')
  @Audited('user.invited')
  @ApiOperation({
    operationId: 'inviteUser',
    summary:
      'Invite a user (admin.users): created in the workspace identity realm with a "set your password" email, and pre-provisioned with roles and groups. 409 EMAIL_TAKEN; 422 EXTERNAL_IDP_MANAGED when users come from an external identity provider',
  })
  @ZodResponse({ status: 201, type: InvitationDto })
  @ApiProblem(400, 401, 403, 409, 422)
  invite(@Body() body: InviteUserDto): Promise<InvitationDto> {
    return this.invitations.invite(body);
  }

  @Get('admin/folders')
  @ApiOperation({
    operationId: 'listAdminFolders',
    summary: 'Every folder (also those the caller cannot read) with its permissions, for administrators (admin.acls). No documents',
  })
  @ZodResponse({ status: 200, type: AdminFolderTreeDto })
  @ApiProblem(401, 403)
  folders(): Promise<AdminFolderTreeDto> {
    return this.acls.adminTree();
  }

  @Post('admin/folders/:id/take-ownership')
  @HttpCode(200)
  @Audited('folder.ownership_taken')
  @ApiOperation({
    operationId: 'takeFolderOwnership',
    summary: 'Give the Administrator role Owner on a folder (admin.acls, reason required; breaks inheritance when needed; high-severity audit)',
  })
  @ZodResponse({ status: 200, type: ResourceAclDto })
  @ApiProblem(400, 401, 403, 404)
  takeOwnership(@Param() p: IdParamDto, @Body() body: TakeOwnershipDto): Promise<ResourceAclDto> {
    return this.acls.takeOwnership(p.id, body.reason);
  }
}
