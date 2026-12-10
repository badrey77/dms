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
export {
  renderRealmTemplate,
  loadRealmTemplate,
  type RealmTemplateVars,
} from './tenancy/realm-template.js';
export {
  RESERVED_SLUGS,
  validateSlug,
  type ResolvedTenant,
  type TenantStatus,
} from './tenancy/types.js';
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
  type RecordPageCountInput,
} from './repository/core-ingest.port.js';

// PIPE contexts: content, capture, pipeline (T1.20-T1.28)
export {
  PipeModule,
  SendOnlyJobQueue,
  createBlobStore,
  PIPE_QUEUES,
  type PipeModuleOptions,
} from './pipe.module.js';
export {
  PIPE_ACCESS_PORT,
  PIPE_AUDIT_PORT,
  PIPE_EVENTS_PORT,
  UnwiredPipeAccessPort,
  UnwiredPipeAuditPort,
  UnwiredPipeEventsPort,
  type PipeAccessPort,
  type PipeAuditPort,
  type PipeAuditEntry,
  type PipeEventsPort,
  type ContentVersionRef,
  type ContentRight,
} from './content/ports.js';
export { BLOB_STORE, PIPE_JOB_QUEUE, MALWARE_SCANNER } from './content/tokens.js';
export { VolumeRegistry, type VolumeInfo, type VolumeRole } from './content/volume-registry.js';
export {
  ContentService,
  type BlobRecord,
  type PageRecord,
  type RenditionRecord,
} from './content/content.service.js';
export { RenditionService, type StoredBlobRef } from './content/rendition.service.js';
export {
  ContentReadService,
  contentDisposition,
  type StreamedContent,
} from './content/content-read.service.js';
export { UploadsService } from './content/uploads.service.js';
export { UploadExpiry } from './content/upload-expiry.js';
export {
  IMAGING_PORT,
  ImagingClient,
  ImagingError,
  type ImagingPort,
} from './content/imaging.client.js';
export { IngestService, type CreateIngestJobInput } from './capture/ingest.service.js';
export { IngestSubmissionAdapter } from './capture/ingest-submission.adapter.js';
export { INGEST_SUBMISSION_PORT, type IngestSubmissionPort, type SubmitCheckinInput } from './repository/ingest-submission.port.js';
export {
  PipelineOrchestrator,
  MAX_JOB_ATTEMPTS,
  nextStage,
  type StageDelivery,
  type DeliveryResult,
} from './pipeline/orchestrator.js';
export { INGEST_DLQ, STAGE_QUEUES, UPLOAD_EXPIRE, StageJobPayload } from './pipeline/queues.js';
export {
  ClamAvScanner,
  parseReply,
  type MalwareScanner,
  type ScanVerdict,
} from './pipeline/clamav.js';
export { sniff, PHASE1_ALLOWLIST, type SniffResult } from './pipeline/sniff.js';
export { StageError, classifyError } from './pipeline/errors.js';
export type { StageHandler, StageContext, StageOutcome } from './pipeline/stage.js';
