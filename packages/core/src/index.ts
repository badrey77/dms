/** @dms/core: the NestJS library shared by apps/api and apps/worker; one folder per bounded context (D-05). */
import 'reflect-metadata';

export { CoreModule, type CoreModuleOptions } from './core.module.js';
export { RequestContext, type HostScope } from './context/request-context.js';
export { AppError, notFound } from './platform/errors.js';
export { ENV } from './platform/tokens.js';
export { DatabaseService, TenantDb } from './platform/database.js';

// tenancy (PlatformDbService is intentionally not exported)
export { TenancyModule } from './tenancy/tenancy.module.js';
export { TenantDirectory, type HostResolution } from './tenancy/tenant-directory.service.js';
export { SecretRefs } from './tenancy/secret-refs.js';
export {
  ProvisioningService,
  WEB_CLIENT_ID,
  type ProvisionTenantInput,
  type ProvisionResult,
  type BrokeredOidcIdp,
} from './tenancy/provisioning.service.js';
export { renderRealmTemplate, loadRealmTemplate, type RealmTemplateVars } from './tenancy/realm-template.js';
export { RESERVED_SLUGS, validateSlug, type ResolvedTenant, type TenantStatus } from './tenancy/types.js';
export type { KcUser } from './tenancy/keycloak-admin.js';

// iam
export { IamModule } from './iam/iam.module.js';
export { UsersService, type UserRecord } from './iam/users.service.js';
export { SessionsService, type SessionRecord } from './iam/sessions.service.js';

// repository
export { RepositoryModule } from './repository/repository.module.js';
export { FoldersService, OWNER_MASK } from './repository/folders.service.js';
export {
  CORE_INGEST_PORT,
  NotImplementedCoreIngestPort,
  type CoreIngestPort,
  type IngestOriginal,
  type RegisterFromIngestInput,
  type RegisterFromIngestResult,
  type FileFromIngestInput,
  type RequestTransitionInput,
} from './repository/core-ingest.port.js';
