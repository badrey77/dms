import { Module } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';
import { KesTenantKms, kesTransport } from './kes-kms.js';
import { NOOP_TENANT_KMS, TENANT_KMS_PORT } from './kms.port.js';
import { TenantKeyRefs } from './tenant-key-refs.js';
import { AuditModule } from '../audit/audit.module.js';
import { KeycloakAdmin } from './keycloak-admin.js';
import { Mailer } from './mailer.js';
import { MeteringService } from './metering.service.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformAuthService } from './platform-auth.service.js';
import { PlatformDbService } from './platform-db.js';
import { PlatformVolumesService } from './platform-volumes.service.js';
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
  TenantKeyRefs,
  PlatformVolumesService,
];

/** Tenancy context (D-32..D-39). PlatformDbService and KeycloakAdmin stay private to this module. */
@Module({
  imports: [AuditModule],
  providers: [
    PlatformDbService,
    KeycloakAdmin,
    ...SERVICES,
    // KMS_MODE=kes: one SSE-KMS key per tenant through MinIO KES (T7.20); default: no per-tenant key (SSE-S3).
    {
      provide: TENANT_KMS_PORT,
      inject: [ENV],
      useFactory: (env: Env) => (env.KMS_MODE === 'kes' ? new KesTenantKms(kesTransport(env), env.KES_KEY_PREFIX) : NOOP_TENANT_KMS),
    },
  ],
  exports: [...SERVICES, TENANT_KMS_PORT],
})
export class TenancyModule {}
