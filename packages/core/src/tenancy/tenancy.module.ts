import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module.js';
import { KeycloakAdmin } from './keycloak-admin.js';
import { Mailer } from './mailer.js';
import { MeteringService } from './metering.service.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformAuthService } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.js';
import { PlatformTenantsService } from './platform-tenants.service.js';
import { ProvisioningService } from './provisioning.service.js';
import { QuotaService } from './quota.service.js';
import { SecretRefs } from './secret-refs.js';
import { SupportAccessService } from './support-access.service.js';
import { TenantAdminService } from './tenant-admin.service.js';
import { TenantDirectory } from './tenant-directory.service.js';
import { TenantIdentityService } from './tenant-identity.service.js';

const SERVICES = [
  TenantDirectory,
  SecretRefs,
  ProvisioningService,
  TenantIdentityService,
  Mailer,
  QuotaService,
  PlatformAuditService,
  PlatformAuthService,
  PlatformTenantsService,
  MeteringService,
  SupportAccessService,
  TenantAdminService,
];

/** Tenancy context (D-32..D-39). PlatformDbService and KeycloakAdmin stay private to this module. */
@Module({
  imports: [AuditModule],
  providers: [PlatformDbService, KeycloakAdmin, ...SERVICES],
  exports: SERVICES,
})
export class TenancyModule {}
