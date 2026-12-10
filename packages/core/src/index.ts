/** @dms/core: the NestJS library shared by apps/api and apps/worker; one folder per bounded context (D-05). */
import 'reflect-metadata';

export { CoreModule, type CoreModuleOptions } from './core.module.js';
export { RequestContext, type HostScope, type ClientInfo } from './context/request-context.js';
export { AppError, notFound } from './platform/errors.js';
export { ENV } from './platform/tokens.js';
export { DatabaseService, TenantDb } from './platform/database.js';
export { OutboxService, type EmitInput } from './platform/outbox.service.js';
export {
  IdempotencyService,
  requestHash,
  type IdempotencyBegin,
  type IdempotencyRequest,
  type StoredResponse,
} from './platform/idempotency.service.js';

// audit
export { AuditModule } from './audit/audit.module.js';
export { AuditService, VIEW_DEDUPE_MS, type AuditActor, type AuditActorType, type AuditInput } from './audit/audit.service.js';
export { ViewDedupe } from './audit/view-dedupe.js';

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
export { AuthorizationService, aclFilter } from './iam/authorization.service.js';

// repository
export { RepositoryModule } from './repository/repository.module.js';
export { FoldersService, OWNER_MASK, type FolderResult } from './repository/folders.service.js';
export { FolderAccess, type LoadedFolder, type FolderRow } from './repository/folder-access.js';
export {
  DocumentAccessService,
  requiredMask,
  type DocumentAccess,
  type DocumentRecord,
  type VersionRecord,
  type LockRecord,
  type LoadOptions,
  type RequiredRights,
} from './repository/document-access.service.js';
export {
  DocumentsService,
  ACTIVITY_HIDDEN_ACTIONS,
  LOCK_TTL_MS,
  type CheckinOutcome,
  type DocumentResult,
} from './repository/documents.service.js';
export { DocumentLifecycleService, type TransitionOptions, type TransitionResult } from './repository/lifecycle.service.js';
export { CoreIngestService } from './repository/core-ingest.service.js';
export { INGEST_SUBMISSION_PORT, type IngestSubmissionPort, type SubmitCheckinInput } from './repository/ingest-submission.port.js';
export {
  CORE_INGEST_PORT,
  NotImplementedCoreIngestPort,
  type CoreIngestPort,
  type IngestOriginal,
  type RegisterFromIngestInput,
  type RegisterFromIngestResult,
  type FileFromIngestInput,
  type RequestTransitionInput,
  type RecordPageCountInput,
} from './repository/core-ingest.port.js';
