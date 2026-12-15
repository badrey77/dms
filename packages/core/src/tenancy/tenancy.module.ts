import { Module } from '@nestjs/common';
import { KeycloakAdmin } from './keycloak-admin.js';
import { PlatformDbService } from './platform-db.js';
import { ProvisioningService } from './provisioning.service.js';
import { SecretRefs } from './secret-refs.js';
import { TenantDirectory } from './tenant-directory.service.js';
import { TenantIdentityService } from './tenant-identity.service.js';

/** Tenancy context (D-32..D-39). PlatformDbService stays private to this module. */
@Module({
  providers: [PlatformDbService, TenantDirectory, SecretRefs, KeycloakAdmin, ProvisioningService, TenantIdentityService],
  exports: [TenantDirectory, SecretRefs, ProvisioningService, TenantIdentityService],
})
export class TenancyModule {}
