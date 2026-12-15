import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { TenancyModule } from '../tenancy/tenancy.module.js';
import { AclCache } from './acl-cache.js';
import { AuthorizationService } from './authorization.service.js';
import { GroupSyncService } from './group-sync.service.js';
import { IdentityAdminService } from './identity-admin.service.js';
import { InvitationsService } from './invitations.service.js';
import { PrincipalDirectory } from './principal-directory.service.js';
import { PreferencesService } from './preferences.service.js';
import { PrincipalsService } from './principals.service.js';
import { SessionsService } from './sessions.service.js';
import { UsersService } from './users.service.js';

const PROVIDERS = [UsersService, SessionsService, AuthorizationService, AclCache, PrincipalDirectory, GroupSyncService, PrincipalsService, IdentityAdminService, PreferencesService, InvitationsService];

/** IAM context: users (JIT), BFF sessions, groups/roles, principal directory, authorization v1 (T2.01–T2.05). */
@Module({
  imports: [AuditModule, TenancyModule],
  providers: PROVIDERS,
  exports: PROVIDERS,
})
export class IamModule {}
