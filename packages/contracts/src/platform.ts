/**
 * Phase 7 contracts (phase7-interfaces.md): the platform API (`/platform/v1`, operators), the tenant admin API
 * (`/tenant`, `/tenant/idps`, `/tenant/usage`, support access) and quotas.
 */
import { z } from 'zod';
import { OcrLanguage } from './ingest/ingest.js';

const iso = z.iso.datetime({ offset: true });
const slugField = z.string().trim().toLowerCase().min(2).max(32);

// ---- quotas and plans (T7.04, D-38) ----

/** `null` = unlimited. Keys mirror `tenant_quota`. */
export const QuotaValuesSchema = z
  .object({
    storageBytes: z.number().int().nonnegative().nullable(),
    documents: z.number().int().nonnegative().nullable(),
    users: z.number().int().nonnegative().nullable(),
    ocrPagesPerMonth: z.number().int().nonnegative().nullable(),
    maxFileBytes: z.number().int().positive(),
    filesPerBatch: z.number().int().positive(),
    ingestConcurrency: z.number().int().positive(),
    apiRatePerMinute: z.number().int().positive(),
  })
  .meta({ id: 'QuotaValues' });
export type QuotaValues = z.infer<typeof QuotaValuesSchema>;
export type QuotaMetric = keyof QuotaValues;

export const QuotaOverridesSchema = QuotaValuesSchema.partial().meta({ id: 'QuotaOverrides' });
export type QuotaOverrides = z.infer<typeof QuotaOverridesSchema>;

export const PlanSchema = z
  .object({ id: z.string(), name: z.string(), description: z.string(), quota: QuotaValuesSchema })
  .meta({ id: 'Plan' });
export type Plan = z.infer<typeof PlanSchema>;

export const UsageSnapshotSchema = z
  .object({
    storageBytes: z.number().int(),
    documents: z.number().int(),
    users: z.number().int(),
    ocrPagesThisMonth: z.number().int(),
  })
  .meta({ id: 'UsageSnapshot' });
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;

export const UsageMeterSchema = z
  .object({
    metric: z.enum(['storageBytes', 'documents', 'users', 'ocrPagesPerMonth']),
    used: z.number().int(),
    limit: z.number().int().nullable(),
    /** used / limit, or null when unlimited. */
    ratio: z.number().nullable(),
    warning: z.boolean(),
    exceeded: z.boolean(),
  })
  .meta({ id: 'UsageMeter' });

/** `GET /tenant/usage` (and the usage block of the platform tenant detail). */
export const TenantUsageSchema = z
  .object({
    plan: z.string(),
    planName: z.string(),
    usage: UsageSnapshotSchema,
    quota: QuotaValuesSchema,
    meters: z.array(UsageMeterSchema),
    /** Warning threshold (0.8). */
    warnAt: z.number(),
  })
  .meta({ id: 'TenantUsage' });
export type TenantUsage = z.infer<typeof TenantUsageSchema>;

/** `limit` detail of a `QUOTA_EXCEEDED` problem. */
export const QuotaLimitSchema = z
  .object({ metric: z.string(), limit: z.number().int().nullable(), used: z.number().int(), requested: z.number().int().optional() })
  .meta({ id: 'QuotaLimit' });
export type QuotaLimit = z.infer<typeof QuotaLimitSchema>;

// ---- platform API: tenants (T7.01, T7.02, T7.06) ----

export const TenantStatusSchema = z.enum(['provisioning', 'active', 'suspended', 'failed', 'deleting', 'deleted']);

export const ProvisioningInfoSchema = z
  .object({
    attempts: z.number().int(),
    error: z.string().nullable(),
    /** Steps already completed (`realm`, `kms`, `seed`, `invite`, ...): provisioning is resumable. */
    steps: z.array(z.string()),
  })
  .meta({ id: 'ProvisioningInfo' });

export const PlatformTenantSchema = z
  .object({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    status: TenantStatusSchema,
    domain: z.string(),
    plan: z.string(),
    storageUsedBytes: z.number().int(),
    createdAt: iso,
  })
  .meta({ id: 'PlatformTenant' });
export type PlatformTenant = z.infer<typeof PlatformTenantSchema>;

export const PlatformTenantListSchema = z.object({ items: z.array(PlatformTenantSchema) }).meta({ id: 'PlatformTenantList' });

export const PlatformTenantDetailSchema = PlatformTenantSchema.extend({
  adminEmail: z.string().nullable(),
  provisioning: ProvisioningInfoSchema,
  suspendedAt: iso.nullable(),
  suspendedReason: z.string().nullable(),
  quota: QuotaValuesSchema,
  overrides: QuotaOverridesSchema,
  usage: TenantUsageSchema,
}).meta({ id: 'PlatformTenantDetail' });
export type PlatformTenantDetail = z.infer<typeof PlatformTenantDetailSchema>;

export const CreateTenantSchema = z
  .object({
    slug: slugField,
    name: z.string().trim().min(1).max(200),
    plan: z.string().default('trial'),
    adminEmail: z.email().max(320),
  })
  .meta({ id: 'CreateTenant' });
export type CreateTenant = z.infer<typeof CreateTenantSchema>;

export const UpdatePlatformTenantSchema = z
  .object({ plan: z.string().optional(), name: z.string().trim().min(1).max(200).optional(), quotaOverrides: QuotaOverridesSchema.optional() })
  .meta({ id: 'UpdatePlatformTenant' });
export type UpdatePlatformTenant = z.infer<typeof UpdatePlatformTenantSchema>;

export const SuspendTenantSchema = z.object({ reason: z.string().trim().min(3).max(500) }).meta({ id: 'SuspendTenant' });

export const PlatformMeSchema = z
  .object({ subject: z.string(), name: z.string(), email: z.string().nullable(), roles: z.array(z.string()) })
  .meta({ id: 'PlatformMe' });

export const PlatformAuditEventSchema = z
  .object({
    id: z.number().int(),
    occurredAt: iso,
    actorType: z.string(),
    actorId: z.string().nullable(),
    action: z.string(),
    tenantId: z.uuid().nullable(),
    targetType: z.string().nullable(),
    targetId: z.string().nullable(),
    details: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'PlatformAuditEvent' });
export const PlatformAuditPageSchema = z.object({ items: z.array(PlatformAuditEventSchema) }).meta({ id: 'PlatformAuditPage' });

export const PlatformPlanListSchema = z.object({ items: z.array(PlanSchema) }).meta({ id: 'PlanList' });

export const UsageDaySchema = z
  .object({
    day: z.string(),
    storageBytes: z.number().int(),
    documents: z.number().int(),
    usersTotal: z.number().int(),
    activeUsers: z.number().int(),
    ocrPages: z.number().int(),
    ingestJobs: z.number().int(),
    apiCalls: z.number().int(),
  })
  .meta({ id: 'UsageDay' });
export const UsageHistorySchema = z.object({ items: z.array(UsageDaySchema) }).meta({ id: 'UsageHistory' });

export const MeterResultSchema = z
  .object({ day: z.string(), tenants: z.number().int(), reported: z.number().int(), failed: z.number().int(), webhook: z.boolean() })
  .meta({ id: 'MeterResult' });
export type MeterResult = z.infer<typeof MeterResultSchema>;

// ---- support access (T7.07) ----

export const SupportGrantStatusSchema = z.enum(['requested', 'approved', 'denied', 'revoked', 'expired']);

export const SupportGrantSchema = z
  .object({
    id: z.uuid(),
    tenantId: z.uuid(),
    tenantSlug: z.string().optional(),
    reason: z.string(),
    status: SupportGrantStatusSchema,
    requestedBy: z.string(),
    requestedByName: z.string(),
    requestedAt: iso,
    decidedByName: z.string().nullable(),
    decidedAt: iso.nullable(),
    startsAt: iso.nullable(),
    expiresAt: iso.nullable(),
  })
  .meta({ id: 'SupportGrant' });
export type SupportGrant = z.infer<typeof SupportGrantSchema>;
export const SupportGrantListSchema = z.object({ items: z.array(SupportGrantSchema) }).meta({ id: 'SupportGrantList' });

export const RequestSupportAccessSchema = z.object({ reason: z.string().trim().min(3).max(500) }).meta({ id: 'RequestSupportAccess' });
export const ApproveSupportAccessSchema = z
  .object({ durationMinutes: z.number().int().min(5).max(7 * 24 * 60).default(60) })
  .meta({ id: 'ApproveSupportAccess' });

// ---- tenant admin API (T7.03) ----

export const TenantSettingsSchema = z
  .object({
    slug: z.string(),
    name: z.string(),
    plan: z.string(),
    status: TenantStatusSchema,
    domain: z.string(),
    branding: z.object({ hasLogo: z.boolean(), logoUrl: z.string().nullable() }),
    /** Workspace OCR language default (null: the server default, `auto`). */
    ocrLanguage: OcrLanguage.nullable().optional(),
  })
  .meta({ id: 'TenantSettings' });
export type TenantSettings = z.infer<typeof TenantSettingsSchema>;

export const UpdateTenantSettingsSchema = z
  .object({ name: z.string().trim().min(1).max(200).optional(), ocrLanguage: OcrLanguage.nullable().optional() })
  .meta({ id: 'UpdateTenantSettings' });

/** Logo upload: a small PNG/JPEG/SVG sent as base64 (<= 256 KiB decoded). */
export const UploadLogoSchema = z
  .object({ contentType: z.enum(['image/png', 'image/jpeg', 'image/svg+xml', 'image/webp']), dataBase64: z.string().min(1).max(400_000) })
  .meta({ id: 'UploadLogo' });
export const MAX_LOGO_BYTES = 256 * 1024;

export const IdpKindSchema = z.enum(['oidc', 'saml']);
const aliasField = z.string().regex(/^[a-z][a-z0-9-]{1,40}$/, 'lowercase letters, digits and dashes');

export const OidcIdpConfigSchema = z.object({
  kind: z.literal('oidc'),
  issuer: z.url(),
  clientId: z.string().min(1).max(200),
  clientSecret: z.string().min(1).max(500),
  scopes: z.string().max(200).optional(),
});
export const SamlIdpConfigSchema = z.object({
  kind: z.literal('saml'),
  /** Either the metadata URL or the SSO URL + signing certificate. */
  metadataUrl: z.url().optional(),
  singleSignOnUrl: z.url().optional(),
  entityId: z.string().max(500).optional(),
  signingCertificate: z.string().max(10_000).optional(),
});

export const CreateIdpSchema = z
  .object({
    alias: aliasField,
    displayName: z.string().trim().min(1).max(100),
    config: z.discriminatedUnion('kind', [OidcIdpConfigSchema, SamlIdpConfigSchema]),
    /** Users come from this provider: local invitations are then refused (422 EXTERNAL_IDP_MANAGED). Default false. */
    managesUsers: z.boolean().default(false),
  })
  .meta({ id: 'CreateIdp' });
export type CreateIdp = z.infer<typeof CreateIdpSchema>;

export const UpdateIdpSchema = z
  .object({
    displayName: z.string().trim().min(1).max(100).optional(),
    enabled: z.boolean().optional(),
    managesUsers: z.boolean().optional(),
    config: z.discriminatedUnion('kind', [OidcIdpConfigSchema.partial({ clientSecret: true }), SamlIdpConfigSchema]).optional(),
  })
  .meta({ id: 'UpdateIdp' });

export const IdpMapperSchema = z
  .object({
    name: z.string().regex(/^[a-zA-Z0-9 _.-]{1,60}$/),
    /** `attribute`: claim -> user attribute. `group`: members whose claim matches `value` join the realm group `group`. */
    kind: z.enum(['attribute', 'group']),
    claim: z.string().min(1).max(100),
    userAttribute: z.string().max(100).optional(),
    /** Regular expression the claim value must match (kind `group`). */
    value: z.string().max(200).optional(),
    group: z.string().max(200).optional(),
  })
  .meta({ id: 'IdpMapper' });
export type IdpMapper = z.infer<typeof IdpMapperSchema>;
export const SetIdpMappersSchema = z.object({ mappers: z.array(IdpMapperSchema).max(50) }).meta({ id: 'SetIdpMappers' });

export const IdpSchema = z
  .object({
    alias: z.string(),
    kind: IdpKindSchema,
    displayName: z.string(),
    enabled: z.boolean(),
    managesUsers: z.boolean(),
    syncStatus: z.enum(['pending', 'synced', 'error']),
    /** Non-secret configuration (issuer, clientId, metadata URL...). Secrets are never returned. */
    config: z.record(z.string(), z.unknown()),
    mappers: z.array(IdpMapperSchema),
  })
  .meta({ id: 'Idp' });
export type Idp = z.infer<typeof IdpSchema>;
export const IdpListSchema = z.object({ items: z.array(IdpSchema) }).meta({ id: 'IdpList' });

export const TestIdpConfigSchema = z
  .object({ config: z.discriminatedUnion('kind', [OidcIdpConfigSchema.partial({ clientSecret: true, clientId: true }), SamlIdpConfigSchema]) })
  .meta({ id: 'TestIdpConfig' });

export type UpdateIdp = z.infer<typeof UpdateIdpSchema>;

export const IdpTestResultSchema = z
  .object({ ok: z.boolean(), message: z.string(), details: z.record(z.string(), z.unknown()).optional() })
  .meta({ id: 'IdpTestResult' });
export type IdpTestResult = z.infer<typeof IdpTestResultSchema>;
export type UsageDay = z.infer<typeof UsageDaySchema>;

// ---- storage volumes (T7.22, D-36) ----

export const VolumeRoleSchema = z.enum(['primary', 'staging', 'derived', 'quarantine', 'archive']).meta({ id: 'VolumeRole' });
export const VolumeStatusSchema = z.enum(['active', 'read_only', 'draining', 'retired']).meta({ id: 'VolumeStatus' });
/** Roles a tenant can be mapped to (staging stays the shared default). */
export const TenantVolumeRoleSchema = z.enum(['primary', 'derived', 'quarantine', 'archive']).meta({ id: 'TenantVolumeRole' });

export const PlatformVolumeSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    role: VolumeRoleSchema,
    bucket: z.string(),
    prefix: z.string(),
    isDefault: z.boolean(),
    status: VolumeStatusSchema,
    /** Capacity set by the operator (volume stats compare usage with it); null = unknown. */
    capacityBytes: z.number().nullable(),
    tenantCount: z.number().int().nonnegative(),
    createdAt: iso,
  })
  .meta({ id: 'PlatformVolume' });
export type PlatformVolume = z.infer<typeof PlatformVolumeSchema>;
export const PlatformVolumeListSchema = z.object({ items: z.array(PlatformVolumeSchema) }).meta({ id: 'PlatformVolumeList' });

export const CreatePlatformVolumeSchema = z
  .object({
    name: z.string().trim().min(2).max(64),
    role: VolumeRoleSchema,
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    prefix: z.string().regex(/^([a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*)?$/).default(''),
    /** Default volume of its role (used by tenants without a mapping). Only one default per role: it replaces the previous one. */
    isDefault: z.boolean().default(false),
  })
  .meta({ id: 'CreatePlatformVolume' });
export type CreatePlatformVolume = z.infer<typeof CreatePlatformVolumeSchema>;

export const UpdatePlatformVolumeSchema = z
  .object({ status: VolumeStatusSchema.optional(), capacityBytes: z.number().int().positive().nullable().optional() })
  .refine((v) => v.status !== undefined || v.capacityBytes !== undefined, 'status or capacityBytes is required')
  .meta({ id: 'UpdatePlatformVolume' });

export const TenantVolumeAssignmentSchema = z
  .object({ role: TenantVolumeRoleSchema, volume: PlatformVolumeSchema.omit({ tenantCount: true }), assignedAt: iso })
  .meta({ id: 'TenantVolumeAssignment' });
export const TenantVolumeListSchema = z.object({ items: z.array(TenantVolumeAssignmentSchema) }).meta({ id: 'TenantVolumeList' });
export const AssignTenantVolumeSchema = z.object({ volumeId: z.uuid() }).meta({ id: 'AssignTenantVolume' });
export const TenantVolumeParamSchema = z.object({ id: z.uuid(), role: TenantVolumeRoleSchema }).meta({ id: 'TenantVolumeParam' });
