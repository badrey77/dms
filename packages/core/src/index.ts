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
export { PlatformVolumesService } from './tenancy/platform-volumes.service.js';
export { PlatformTenantsService } from './tenancy/platform-tenants.service.js';
export { PlatformAuditService } from './tenancy/platform-audit.service.js';
export { PlatformAuthService, PLATFORM_OPERATOR_ROLE, PLATFORM_CLIENT_IDS } from './tenancy/platform-auth.service.js';
export { QuotaService, WARN_AT, mergeQuota } from './tenancy/quota.service.js';
export { assertStorageQuota, assertUserQuota, storageUsedBytes, formatBytes } from './tenancy/quota-check.js';
export { MeteringService, signWebhook, SIGNATURE_HEADER } from './tenancy/metering.service.js';
export { SupportAccessService, type SupportSession } from './tenancy/support-access.service.js';
export { KeycloakAdmin, KeycloakAdminError } from './tenancy/keycloak-admin.js';
export { TenantAdminService } from './tenancy/tenant-admin.service.js';
export { KesTenantKms, kesTransport, type KesTransport } from './tenancy/kes-kms.js';
export { TenantKeyRefs } from './tenancy/tenant-key-refs.js';
export { TENANT_KMS_PORT, NOOP_TENANT_KMS, type TenantKmsPort } from './tenancy/kms.port.js';
export { PLATFORM_PROVISION, PLATFORM_METER_USAGE, PROVISION_RETRY_LIMIT, type ProvisionJobPayload } from './tenancy/queues.js';
export type { PlatformOperator } from './context/request-context.js';
export {
  ProvisioningService,
  WEB_CLIENT_ID,
  smtpExtraOf,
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
export { AuditSealService, GENESIS_HASH, chainHash, type SealResult } from './audit/audit-seal.service.js';
export { AuditLogService } from './audit/audit-log.service.js';
export { AuditLogModule } from './audit/audit-log.module.js';
export { IamModule } from './iam/iam.module.js';
export { UsersService, type UserRecord } from './iam/users.service.js';
export { SessionsService, type SessionRecord } from './iam/sessions.service.js';
export { AuthorizationService, aclFilter } from './iam/authorization.service.js';
export { AclCache } from './iam/acl-cache.js';
export { PrincipalDirectory, type PrincipalAttributes } from './iam/principal-directory.service.js';
export { GroupSyncService, normalizeClaimGroups } from './iam/group-sync.service.js';
export { PrincipalsService, type PrincipalKey } from './iam/principals.service.js';
export { IdentityAdminService } from './iam/identity-admin.service.js';
export { InvitationsService, INVITATION_LIFESPAN_SECONDS } from './iam/invitations.service.js';
export { TenantIdentityService, type TenantIdentity } from './tenancy/tenant-identity.service.js';
export { PreferencesService, type PreferencesResult } from './iam/preferences.service.js';

// repository
export { RepositoryModule } from './repository/repository.module.js';
export { FoldersService, OWNER_MASK, type FolderResult } from './repository/folders.service.js';
export { FolderAccess, FOLDER_COLUMNS, type LoadedFolder, type FolderRow, type FolderLoadOptions } from './repository/folder-access.js';
export { ResourceAclService, type AclResourceKind } from './repository/resource-acl.service.js';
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
export { RecentDocumentsService, RECENT_TOUCH_THROTTLE_MS, RECENT_KEEP_PER_USER } from './repository/recent-documents.service.js';
export { VERSION_CONTENT_PORT, type VersionContentPort } from './repository/version-content.port.js';
export { VersionContentCopier } from './content/version-content-copier.js';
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
export { CorePipeAccessAdapter, CorePipeAuditAdapter, CorePipeEventsAdapter } from './pipe-core.adapters.js';
export { BLOB_STORE, PIPE_JOB_QUEUE, MALWARE_SCANNER } from './content/tokens.js';
export { VolumeRegistry, type VolumeInfo, type VolumeRole } from './content/volume-registry.js';
export {
  ContentService,
  type BlobRecord,
  type PageRecord,
  type RenditionRecord,
  type RenditionIdentity,
} from './content/content.service.js';
export { RenditionService, type StoredBlobRef } from './content/rendition.service.js';
export {
  TextLayerService,
  TEXT_LAYER_BATCH,
  wordsJson,
  type StoredWords,
} from './content/text-layer.service.js';
export { TEXT_LAYER_PARAMS_HASH, pagePresetParamsHash } from './content/renditions.js';
export {
  ContentReadService,
  contentDisposition,
  parseRange,
  type StreamedContent,
  type RangedContent,
} from './content/content-read.service.js';
export {
  RedactionService,
  REDACTION_RUN,
  MAX_REDACTION_PAGES,
  canViewUnredacted,
  findInWords,
  normalizeFind,
  type ViewFlags,
  type ViewVariant,
} from './content/redaction.service.js';
export { redactedOcrParamsHash, redactedPdfParamsHash, redactedImageParamsHash } from './content/renditions.js';
export { UploadsService } from './content/uploads.service.js';
export { UploadExpiry } from './content/upload-expiry.js';
export {
  IMAGING_PORT,
  ImagingClient,
  ImagingError,
  type ImagingPort,
} from './content/imaging.client.js';
export { IngestService, type CreateIngestJobInput } from './capture/ingest.service.js';
export { BulkImportService, MAX_BATCH_ROWS } from './capture/bulk-import.service.js';
export { refreshBatch, batchCounts, batchStatusOf } from './capture/batch-progress.js';
export { parseCsv } from './capture/csv.js';
export { CaptureSourcesService } from './capture/capture-sources.service.js';
export { CapturePoller, type PollReport } from './capture/capture-poller.js';
export { CaptureIngestService, type CaptureSourceRow, type CapturedEmail, type CapturedFile } from './capture/capture-ingest.service.js';
export { CAPTURE_POLL, BLOB_GC, BLOB_SCRUB } from './capture/queues.js';
export { GraphAdapter, GRAPH_FETCH, type FetchLike } from './capture/adapters/graph.adapter.js';
export { DirectoryAdapter } from './capture/adapters/directory.adapter.js';
export { parseEmail } from './capture/adapters/email-parse.js';
export { splitPdfAt, isSeparator } from './capture/separators.js';
export { BlobMaintenanceService, MaintenanceAdminService } from './content/blob-maintenance.service.js';
export { IngestSubmissionAdapter } from './capture/ingest-submission.adapter.js';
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
  DisabledScanner,
  SCAN_DISABLED_ENGINE,
  parseReply,
  type MalwareScanner,
  type ScanVerdict,
} from './pipeline/clamav.js';
export {
  sniff,
  isConvertible,
  CONVERTIBLE_MIMES,
  PHASE1_ALLOWLIST,
  type ConvertibleMime,
  type SniffResult,
} from './pipeline/sniff.js';
export { StageError, classifyError } from './pipeline/errors.js';
export type { StageHandler, StageContext, StageOutcome } from './pipeline/stage.js';
export { NormalizeStage, EAGER_PAGES } from './pipeline/stages/normalize.stage.js';
export { CleanupStage, CLEANUP_MAX_PAGES } from './pipeline/stages/cleanup.stage.js';
export { OcrStage, OCR_BATCH_PAGES } from './pipeline/stages/ocr.stage.js';
export { CoreOcrSettings } from './pipeline/core-ocr-settings.js';
export { OCR_SETTINGS_PORT, resolveOcrLanguage, type OcrSettingsPort } from './pipeline/ocr-language.js';
export { CONVERTER_PORT, ConversionError, GotenbergConverter, type ConverterPort } from './content/converter.js';
export { emlToHtml } from './content/eml.js';
export { loadJob } from './capture/ingest-jobs.js';

// metadata (Phase 4)
export { MetadataModule } from './metadata/metadata.module.js';
export { TemplatesService, type TemplateResult } from './metadata/templates.service.js';
export { MetadataService, type MetadataResult } from './metadata/metadata.service.js';
export { TagsService, documentTags } from './metadata/tags.service.js';
export { loadFields, readValues, type FieldRow } from './metadata/field-values.js';
// search (Phase 5)
export { RealtimeModule } from './realtime/realtime.module.js';
export { RealtimeHub, type RealtimeMessage, type RealtimeSubscriber } from './realtime/realtime.hub.js';
export { RealtimeNotifier, REALTIME_CHANNEL, REALTIME_EVENT_TYPES, type RealtimeNotice } from './realtime/realtime.notifier.js';
export { SearchModule } from './search/search.module.js';
export { AnnotationsModule } from './annotations/annotations.module.js';
export { AnnotationsService, type AnnotationResult } from './annotations/annotations.service.js';
export { StampsService } from './annotations/stamps.service.js';
export { OperationsService, OPERATION_RUN } from './annotations/operations.service.js';
export { SearchService } from './search/search.service.js';
export { TextReextractService, TEXT_REEXTRACT, type TextReextractStats } from './content/text-reextract.service.js';
export { SavedSearchesService } from './search/saved-searches.service.js';
export { SearchIndexer, SEARCH_REINDEX, SEARCH_EVENT_TYPES, projectFields } from './search/search-indexer.js';
export { SearchCompiler, type SearchCatalog, type CompiledSearch } from './search/search-compiler.js';
export { SEARCH_PROVIDER } from './search/tokens.js';
export { DocumentLinksService } from './repository/links.service.js';

// Auto-filing and review (Phase 9)
export { AutoFileService, LOOKUP_PORT, NOOP_LOOKUP, type LookupPort, type TemplateBundle, type FieldBundle } from './pipeline/autofile/autofile.service.js';
export { ReviewService, REVIEW_PERMISSION, type ReviewResult } from './pipeline/autofile/review.service.js';
export { ClassificationAdminService } from './pipeline/autofile/classification-admin.service.js';
export { ClassifyStage, ExtractStage, ValidateStage, type ClassifyOutput, type ExtractOutput, type ProposedPayload } from './pipeline/stages/autofile.stages.js';

// workflow (Phase 12)
export { WorkflowModule } from './workflow/workflow.module.js';
export { WorkflowEngine } from './workflow/workflow-engine.service.js';
export { WorkflowDefsService, WORKFLOW_ADMIN_PERMISSION, type DefResult } from './workflow/workflow-defs.service.js';
export { WorkflowService, type InstanceResult } from './workflow/workflow.service.js';
export { TasksService, type TaskResult } from './workflow/tasks.service.js';
// SLAs, notifications, dev clock (Phase 13)
export { SlaService } from './workflow/sla.service.js';
export { Notifier, DbNotifier, type NotifyInput } from './workflow/notifier.js';
export { NotificationsService, NotificationMailer } from './workflow/notifications.service.js';
export { Clock, SystemClock, FixedClock, DevClock } from './platform/clock.js';
export { grantMask, grantForTask, revokeForTask, WORKFLOW_GRANT_RIGHTS } from './repository/acl-grants.js';
export { DocumentFiledHooks } from './repository/filed-hooks.js';
// records management (Phase 14)
export { RecordsModule } from './records/records.module.js';
export { PurgeService, PURGE_PERMISSION, PURGE_CLI_ACTOR, type PurgeResult } from './records/purge.service.js';
export { RetentionService, RETENTION_RECOMPUTE, RECORDS_ADMIN_PERMISSION, type RecomputeScope } from './records/retention.service.js';
export { HoldsService, LEGAL_HOLD_PERMISSION } from './records/holds.service.js';
export { RecordsService, RECORDS_EVENT_TYPES } from './records/records.service.js';
export { DispositionService, DISPOSITION_EXECUTE, RETENTION_SWEEP, DISPOSE_APPROVE_PERMISSION, type BatchResult, type SkippedDocument } from './records/disposition.service.js';
export { AUDIT_EXPORT, csvField } from './audit/audit-log.service.js';
export { activeHoldsOf, assertDocumentGuard, documentActions, frozenError, heldError } from './repository/record-guards.js';
