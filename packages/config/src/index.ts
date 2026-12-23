/** @dms/config: runtime environment schema (Zod) and a fail-fast loader (T0.04). */
import { z } from 'zod';

const bool = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0', 'yes', 'no', ''])])
  .transform((v) => v === true || v === 'true' || v === '1' || v === 'yes');

const csv = z.string().transform((s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
);

/** Every variable the API, worker and CLIs read. Defaults are the local dev stack (infra/compose). */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().default('dms'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: z.coerce.number().int().positive().default(3000),

  /** Connection strings per DB role (D-33). The API never connects as owner or superuser. */
  DATABASE_URL: z.string().url().default('postgres://dms_api:dms_api@localhost:5432/dms'),
  DATABASE_URL_PLATFORM: z
    .string()
    .url()
    .default('postgres://dms_platform:dms_platform@localhost:5432/dms'),
  DATABASE_URL_OWNER: z.string().url().default('postgres://dms_owner:dms_owner@localhost:5432/dms'),
  /** Outbox relay (worker only): dms_relay, BYPASSRLS with narrow grants (T5.01, D-34). */
  DATABASE_URL_RELAY: z.string().url().default('postgres://dms_relay:dms_relay@localhost:5432/dms'),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  /** Tenancy (D-35). Tenant hosts are `<slug>.<BASE_DOMAIN>`; operators use `platform.<BASE_DOMAIN>`. */
  BASE_DOMAIN: z.string().default('localhost'),
  /** Browser origins of a tenant, `{slug}` is substituted. Used for redirect URIs in the tenant realm. */
  TENANT_ORIGINS: csv.default([
    'http://{slug}.localhost:8080',
    'http://{slug}.localhost:5173',
    'http://{slug}.localhost:3000',
  ]),
  TENANT_CACHE_TTL_SECONDS: z.coerce.number().int().nonnegative().default(60),
  TRUST_PROXY: bool.default(true),

  /** Keycloak (D-35). PUBLIC is the issuer the browser sees; INTERNAL is how this process reaches it. */
  KEYCLOAK_PUBLIC_URL: z.string().url().default('http://auth.localhost:8180'),
  KEYCLOAK_INTERNAL_URL: z.string().url().default('http://localhost:8180'),
  /** Admin REST base (defaults to KEYCLOAK_INTERNAL_URL); tests point it at a fake Keycloak (T5.07). */
  KEYCLOAK_ADMIN_URL: z.string().url().optional(),
  /** How Keycloak reaches itself (brokered IdP token/JWKS calls from inside its container). */
  KEYCLOAK_SELF_URL: z.string().url().default('http://localhost:8080'),
  KEYCLOAK_ADMIN_USER: z.string().default('admin'),
  KEYCLOAK_ADMIN_PASSWORD: z.string().default('admin'),
  KEYCLOAK_SMTP_HOST: z.string().default('mailpit'),
  KEYCLOAK_SMTP_PORT: z.coerce.number().int().default(1025),
  /** devMS: real SMTP for the tenant realms' mails (password reset, invitations). Unset = dev defaults (Mailpit, no auth). */
  KEYCLOAK_SMTP_FROM: z.string().optional(),
  KEYCLOAK_SMTP_USER: z.string().optional(),
  KEYCLOAK_SMTP_PASSWORD: z.string().optional(),
  KEYCLOAK_SMTP_SECURITY: z.enum(['none', 'starttls', 'ssl']).default('none'),
  /** Phase 13: dev-only clock (`POST /api/v1/dev/clock`, offset kept in `dev_clock`). Never enable in production. */
  DEV_CLOCK: bool.default(false),
  /** Phase 7: SMTP used by the API itself (first-admin "workspace ready" email), Mailpit in dev. */
  NOTIFY_SMTP_HOST: z.string().default('localhost'),
  NOTIFY_SMTP_PORT: z.coerce.number().int().default(1025),
  /** devMS: `none` (plain relay), `starttls` or `ssl` (port 465); AUTH PLAIN when NOTIFY_SMTP_USER is set. */
  NOTIFY_SMTP_SECURITY: z.enum(['none', 'starttls', 'ssl']).default('none'),
  NOTIFY_SMTP_USER: z.string().optional(),
  NOTIFY_SMTP_PASSWORD: z.string().optional(),
  NOTIFY_FROM: z.string().default('DMS <no-reply@dms.localhost>'),
  /** Phase 7 (T7.05): signed `tenant.usage_reported` webhook; unset = metering only. */
  USAGE_WEBHOOK_URL: z.string().url().optional(),
  USAGE_WEBHOOK_SECRET: z.string().default('dev-usage-webhook-secret'),
  /** Platform realm (operators): issuer `<KEYCLOAK_PUBLIC_URL>/realms/<PLATFORM_REALM>`. */
  PLATFORM_REALM: z.string().default('platform'),
  /** Tenant realm `sslRequired`. Defaults to `none` outside production (http://*.localhost), `external` in production. */
  KEYCLOAK_SSL_REQUIRED: z.enum(['all', 'external', 'none']).optional(),

  /** BFF sessions (D-08). COOKIE_SECURE=false in dev gives `dms_sid`, true gives `__Host-dms_sid`. */
  COOKIE_SECURE: bool.default(false),
  SESSION_IDLE_MINUTES: z.coerce.number().int().positive().default(30),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().positive().default(10),
  /** 32+ chars. Encrypts tokens at rest, the login-state cookie and `enc:` secret refs. */
  SECRETS_KEY: z.string().min(32).default('dev-only-secrets-key-change-me-0123456789'),

  /** Object storage (D-36). When S3_ENDPOINT is unset the API registers no S3 readiness check. */
  S3_ENDPOINT: z.string().url().optional(),
  /** Endpoint used to sign browser-facing URLs (compose: http://localhost:9000 while the API uses http://minio:9000). */
  S3_PUBLIC_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ACCESS_KEY: z.string().default('dms-app'),
  S3_SECRET_KEY: z.string().default('dms-app-secret'),
  S3_BUCKET_PRIMARY: z.string().default('dms-primary'),
  /** Nightly audit chain anchors (T2.07, D-37); created with Object Lock by infra/minio/bootstrap.sh. */
  S3_BUCKET_AUDIT_ARCHIVE: z.string().default('dms-audit-archive'),

  /**
   * Per-tenant SSE-KMS keys (D-36, T7.20). `none` (default): the single-key SSE-S3 of the dev stack. `kes`: one key per
   * tenant created in MinIO KES (compose profile `kms`), named `<KES_KEY_PREFIX><tenantId>`.
   */
  KMS_MODE: z.enum(['none', 'kes']).default('none'),
  KES_ENDPOINT: z.string().url().default('https://localhost:7373'),
  /** KES API key (`kes identity new`); generated by `infra/kes/gen-dev-certs.sh`, never committed. */
  KES_API_KEY: z.string().optional(),
  /** PEM file of the CA that signed the KES server certificate (empty = system CAs). */
  KES_CA_FILE: z.string().optional(),
  KES_KEY_PREFIX: z.string().default('dms-tenant-'),

  /** Content and capture (PIPE). Buckets come from the `volume` table; these are runtime knobs. */
  /** Presigned PUT/part URL lifetime for uploads (D-13). */
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  /** Uploads not used by an ingest job within this time expire (`upload.expire`). */
  UPLOAD_EXPIRY_HOURS: z.coerce.number().int().positive().default(24),
  /** Presigned GET lifetime of `GET /documents/{id}/content` (MASTER_PLAN §3.5: 60 s). */
  CONTENT_URL_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  /**
   * `clamav` (default): the `scan` stage streams every upload to clamd. `off`: no malware scanning (devMS on small servers
   * without ClamAV); the stage still hashes, sniffs and promotes, and records the engine as `disabled`.
   */
  MALWARE_SCAN: z.enum(['clamav', 'off']).default('clamav'),
  /** ClamAV clamd (INSTREAM) used by the `scan` stage. */
  CLAMAV_HOST: z.string().default('localhost'),
  CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
  CLAMAV_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** Imaging sidecar (D-26). */
  IMAGING_URL: z.string().url().default('http://localhost:8090'),
  IMAGING_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** `/ocr` and `/cleanup` calls run minutes on big scans (sidecar budget IMAGING_OCR_TIMEOUT_SECONDS, 300 s). */
  IMAGING_OCR_TIMEOUT_MS: z.coerce.number().int().positive().default(330_000),
  /** Gotenberg (Office, HTML and e-mail to PDF in `normalize`, T8.22). */
  GOTENBERG_URL: z.string().url().default('http://localhost:3000'),
  GOTENBERG_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** Tesseract language when nothing else decides (`ocrLanguage` job option, folder, tenant): `auto` = OSD script detection. */
  OCR_DEFAULT_LANGUAGE: z.string().regex(/^(auto|[a-z]{3}(\+[a-z]{3})*)$/).default('auto'),
  /** Tesseract language `auto` falls back to for non-Arabic scripts. */
  OCR_FALLBACK_LANGUAGE: z.string().regex(/^[a-z]{3}(\+[a-z]{3})*$/).default('eng'),

  /** Watched folders (T10.21): the directory the worker sees as the root of `directory` capture sources (compose mounts tools/demo/inbox here). */
  CAPTURE_DIR_ROOT: z.string().default('/inbox'),
  /** How often the worker looks for capture sources that are due (a source's own `pollSeconds` still applies). */
  CAPTURE_TICK_MS: z.coerce.number().int().min(1000).default(10_000),
  /** Blobs unreferenced for this long are deleted by the GC job (T10.25). */
  BLOB_GC_GRACE_HOURS: z.coerce.number().min(0).default(24),
  /** Retention sweep (T15.01): documents examined per run, and its cron (the worker's local time zone is UTC). */
  DISPOSITION_SWEEP_CAP: z.coerce.number().int().min(1).max(100_000).default(500),
  DISPOSITION_SWEEP_CRON: z.string().default('0 2 * * *'),
  /** Blobs re-hashed per scrub run (T10.25). */
  BLOB_SCRUB_SAMPLE: z.coerce.number().int().min(1).default(50),
  /** Pages OCR'd in parallel by one `ocr` stage run, and pages per sidecar call (T10.26). */
  OCR_PAGE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  OCR_PAGES_PER_CALL: z.coerce.number().int().min(1).max(20).default(2),

  /** Observability (D-30). */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
  METRICS_ENABLED: bool.default(true),
});

export type Env = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super(`Invalid environment:\n${issues.map((i) => `  - ${i.path}: ${i.message}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Parse and validate the environment. Throws {@link ConfigError} listing every problem (fail fast at boot).
 * In production the dev defaults for secrets are rejected.
 */
export function loadConfig(source: Record<string, string | undefined> = process.env): Env {
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, v]) => v !== undefined && v !== ''),
  );
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  const env = parsed.data;
  if (env.NODE_ENV === 'production') {
    const problems: { path: string; message: string }[] = [];
    if (!source.SECRETS_KEY)
      problems.push({ path: 'SECRETS_KEY', message: 'must be set in production' });
    if (!env.COOKIE_SECURE)
      problems.push({ path: 'COOKIE_SECURE', message: 'must be true in production' });
    if (problems.length) throw new ConfigError(problems);
  }
  env.KEYCLOAK_SSL_REQUIRED ??= env.NODE_ENV === 'production' ? 'external' : 'none';
  return env;
}

/** Origins of one tenant, from {@link Env.TENANT_ORIGINS}. */
export function tenantOrigins(env: Pick<Env, 'TENANT_ORIGINS'>, slug: string): string[] {
  return env.TENANT_ORIGINS.map((o) => o.replaceAll('{slug}', slug));
}
