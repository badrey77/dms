import {
  Global,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
  type Provider,
} from '@nestjs/common';
import type { Env } from '@dms/config';
import { PgBossJobQueue, type JobQueue, type QueueDefinition, type SendOptions } from '@dms/queue';
import { S3BlobStore, createS3Client, type BlobStore } from '@dms/storage';
import { IngestSubmissionAdapter } from './capture/ingest-submission.adapter.js';
import { BulkImportService } from './capture/bulk-import.service.js';
import { DirectoryAdapter } from './capture/adapters/directory.adapter.js';
import { GraphAdapter } from './capture/adapters/graph.adapter.js';
import { ImapAdapter } from './capture/adapters/imap.adapter.js';
import { S3PrefixAdapter } from './capture/adapters/s3-prefix.adapter.js';
import { CaptureIngestService } from './capture/capture-ingest.service.js';
import { CapturePoller } from './capture/capture-poller.js';
import { CaptureSourcesService } from './capture/capture-sources.service.js';
import { BLOB_GC, BLOB_SCRUB, CAPTURE_POLL } from './capture/queues.js';
import { BlobMaintenanceService, MaintenanceAdminService } from './content/blob-maintenance.service.js';
import { IngestService } from './capture/ingest.service.js';
import { INGEST_SUBMISSION_PORT, type IngestSubmissionPort } from './repository/ingest-submission.port.js';
import { ContentReadService } from './content/content-read.service.js';
import { ContentService } from './content/content.service.js';
import { CONVERTER_PORT, GotenbergConverter, type ConverterPort } from './content/converter.js';
import { IMAGING_PORT, ImagingClient, type ImagingPort } from './content/imaging.client.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, PIPE_EVENTS_PORT } from './content/ports.js';
import { CorePipeAccessAdapter, CorePipeAuditAdapter, CorePipeEventsAdapter } from './pipe-core.adapters.js';
import { RedactionService, REDACTION_RUN } from './content/redaction.service.js';
import { RenditionService } from './content/rendition.service.js';
import { TextLayerService } from './content/text-layer.service.js';
import { TEXT_REEXTRACT, TextReextractService } from './content/text-reextract.service.js';
import { TenantKeyRefs } from './tenancy/tenant-key-refs.js';
import { BLOB_STORE, MALWARE_SCANNER, PIPE_JOB_QUEUE } from './content/tokens.js';
import { UploadExpiry } from './content/upload-expiry.js';
import { UploadsService } from './content/uploads.service.js';
import { VolumeRegistry } from './content/volume-registry.js';
import { ClamAvScanner, DisabledScanner, type MalwareScanner } from './pipeline/clamav.js';
import { PipelineOrchestrator } from './pipeline/orchestrator.js';
import { INGEST_DLQ, STAGE_QUEUES, UPLOAD_EXPIRE } from './pipeline/queues.js';
import { FileStage, RegisterStage } from './pipeline/stages/register-file.stage.js';
import { CleanupStage } from './pipeline/stages/cleanup.stage.js';
import { NormalizeStage } from './pipeline/stages/normalize.stage.js';
import { CoreOcrSettings } from './pipeline/core-ocr-settings.js';
import { OCR_SETTINGS_PORT } from './pipeline/ocr-language.js';
import { OcrStage } from './pipeline/stages/ocr.stage.js';
import { ScanStage } from './pipeline/stages/scan.stage.js';
import { AutoFileService, LOOKUP_PORT, NOOP_LOOKUP } from './pipeline/autofile/autofile.service.js';
import { ClassificationAdminService } from './pipeline/autofile/classification-admin.service.js';
import { ReviewService } from './pipeline/autofile/review.service.js';
import { BarcodeService } from './pipeline/barcode.service.js';
import { ClassifyStage, ExtractStage, ValidateStage } from './pipeline/stages/autofile.stages.js';
import { DatabaseService } from './platform/database.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from './repository/core-ingest.port.js';
import type { PipeAccessPort, PipeAuditPort, PipeEventsPort } from './content/ports.js';

/** Every queue the PIPE contexts send to, dead-letter queue first. */
export const PIPE_QUEUES: readonly QueueDefinition[] = [
  INGEST_DLQ,
  ...Object.values(STAGE_QUEUES),
  UPLOAD_EXPIRE,
  CAPTURE_POLL,
  BLOB_GC,
  BLOB_SCRUB,
  REDACTION_RUN,
  TEXT_REEXTRACT,
];

type PortProvider<T> =
  | { useValue: T }
  | { useClass: new (...args: never[]) => T }
  | { useExisting: unknown }
  | { useFactory: (...args: never[]) => T; inject?: unknown[] };

export interface PipeModuleOptions {
  env: Env;
  /** The worker passes its own queue; the API defaults to a send-only pg-boss on DATABASE_URL. */
  queue?: JobQueue;
  blobStore?: BlobStore;
  imaging?: ImagingPort;
  /** Gotenberg client (Office, HTML, e-mail to PDF); tests pass a fake. */
  converter?: ConverterPort;
  scanner?: MalwareScanner;
  /** CORE adapters. Default: the real CORE services (`CorePipe*Adapter`, pipe-core.adapters.ts); tests may override. */
  access?: PortProvider<PipeAccessPort>;
  audit?: PortProvider<PipeAuditPort>;
  events?: PortProvider<PipeEventsPort>;
  /** Overrides CoreModule's CORE_INGEST_PORT inside PIPE (tests only; production uses CORE's binding). */
  coreIngest?: CoreIngestPort;
  /** Overrides PIPE's IngestSubmissionAdapter (CORE's tests of check-in without the pipeline). */
  ingestSubmission?: IngestSubmissionPort;
}

/**
 * pg-boss for processes that only enqueue (the API): connects and creates the PIPE queues on first send, so
 * building the app (OpenAPI generation, tests) opens no connection.
 */
export class SendOnlyJobQueue implements JobQueue, OnApplicationShutdown {
  private ready: Promise<void> | undefined;

  constructor(private readonly inner: JobQueue) {}

  private ensure(): Promise<void> {
    this.ready ??= (async () => {
      await this.inner.start();
      for (const q of PIPE_QUEUES) await this.inner.createQueue(q);
    })().catch((e: unknown) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  start(): Promise<void> {
    return this.ensure();
  }
  stop(options?: { graceful?: boolean; timeoutMs?: number }): Promise<void> {
    return this.ready ? this.inner.stop(options) : Promise.resolve();
  }
  createQueue(def: QueueDefinition): Promise<void> {
    return this.ensure().then(() => this.inner.createQueue(def));
  }
  async send<P extends object>(
    def: QueueDefinition<P>,
    payload: P,
    options?: SendOptions,
  ): Promise<string | null> {
    await this.ensure();
    return this.inner.send(def, payload, options);
  }
  work(): Promise<string> {
    return Promise.reject(new Error('SendOnlyJobQueue cannot consume jobs'));
  }
  schedule(): Promise<void> {
    return Promise.reject(new Error('SendOnlyJobQueue cannot schedule jobs'));
  }
  stats() {
    return this.inner.stats();
  }
  async onApplicationShutdown(): Promise<void> {
    await this.stop({ graceful: true, timeoutMs: 5000 });
  }
}

export function createBlobStore(env: Env, keyRefs?: Pick<TenantKeyRefs, 'refOf'>): BlobStore {
  const creds = {
    region: env.S3_REGION,
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  };
  const endpoint = env.S3_ENDPOINT ?? 'http://localhost:9000';
  return new S3BlobStore({
    client: createS3Client({ endpoint, ...creds }),
    ...(env.S3_PUBLIC_ENDPOINT && {
      presignClient: createS3Client({ endpoint: env.S3_PUBLIC_ENDPOINT, ...creds }),
    }),
    // The dms-app user has no ListBucket: S3 answers 403 for missing keys (D-36).
    forbiddenMeansNotFound: true,
    // KMS_MODE=kes: writes use the tenant's own key when it has one (tenant.kms_key_ref); otherwise the server default.
    ...(env.KMS_MODE === 'kes' && keyRefs && {
      encryption: async (tenantId: string) => {
        const kmsKeyId = await keyRefs.refOf(tenantId);
        return kmsKeyId ? { kind: 'sse-kms' as const, kmsKeyId } : undefined;
      },
    }),
  });
}

function port<T>(
  token: symbol,
  given: PortProvider<T> | undefined,
  fallback: new (...args: never[]) => T,
): Provider {
  return given
    ? ({ provide: token, ...given } as Provider)
    : { provide: token, useClass: fallback };
}

/**
 * PIPE contexts (D-05: core/content, core/capture, core/pipeline) as one global module, imported next to
 * `CoreModule.forRoot` by apps/api and apps/worker. Needs CoreModule's global providers (DatabaseService,
 * TenantDb, RequestContext, ENV, CORE_INGEST_PORT).
 */
@Global()
@Module({})
export class PipeModule {
  static forRoot(opts: PipeModuleOptions): DynamicModule {
    const queueProvider: Provider = opts.queue
      ? { provide: PIPE_JOB_QUEUE, useValue: opts.queue }
      : {
          provide: PIPE_JOB_QUEUE,
          useFactory: () =>
            new SendOnlyJobQueue(
              PgBossJobQueue.fromConnection({
                connectionString: opts.env.DATABASE_URL,
                applicationName: `${opts.env.SERVICE_NAME}-queue`,
                max: 2,
                supervise: false,
                migrate: false,
                createSchema: false,
              }),
            ),
        };
    const providers: Provider[] = [
      queueProvider,
      {
        provide: BLOB_STORE,
        inject: [{ token: TenantKeyRefs, optional: true }],
        useFactory: (keyRefs?: TenantKeyRefs) => opts.blobStore ?? createBlobStore(opts.env, keyRefs),
      },
      opts.imaging
        ? { provide: IMAGING_PORT, useValue: opts.imaging }
        : { provide: IMAGING_PORT, useClass: ImagingClient },
      opts.converter
        ? { provide: CONVERTER_PORT, useValue: opts.converter }
        : { provide: CONVERTER_PORT, useClass: GotenbergConverter },
      opts.scanner
        ? { provide: MALWARE_SCANNER, useValue: opts.scanner }
        : opts.env.MALWARE_SCAN === 'off'
          ? { provide: MALWARE_SCANNER, useClass: DisabledScanner }
          : { provide: MALWARE_SCANNER, useClass: ClamAvScanner },
      port(PIPE_ACCESS_PORT, opts.access, CorePipeAccessAdapter),
      port(PIPE_AUDIT_PORT, opts.audit, CorePipeAuditAdapter),
      port(PIPE_EVENTS_PORT, opts.events, CorePipeEventsAdapter),
      ...(opts.coreIngest ? [{ provide: CORE_INGEST_PORT, useValue: opts.coreIngest }] : []),
      { provide: OCR_SETTINGS_PORT, useClass: CoreOcrSettings },
      VolumeRegistry,
      ContentService,
      RenditionService,
      TextLayerService,
      TextReextractService,
      RedactionService,
      UploadsService,
      ContentReadService,
      UploadExpiry,
      IngestService,
      BulkImportService,
      CaptureIngestService,
      CaptureSourcesService,
      CapturePoller,
      DirectoryAdapter,
      S3PrefixAdapter,
      ImapAdapter,
      GraphAdapter,
      BlobMaintenanceService,
      MaintenanceAdminService,
      // CORE's check-in (T1.09) submits through this port; PipeModule is global, so CORE resolves it.
      opts.ingestSubmission
        ? { provide: INGEST_SUBMISSION_PORT, useValue: opts.ingestSubmission }
        : { provide: INGEST_SUBMISSION_PORT, useClass: IngestSubmissionAdapter },
      ScanStage,
      RegisterStage,
      NormalizeStage,
      CleanupStage,
      OcrStage,
      FileStage,
      { provide: LOOKUP_PORT, useValue: NOOP_LOOKUP },
      AutoFileService,
      ClassificationAdminService,
      ReviewService,
      BarcodeService,
      ClassifyStage,
      ExtractStage,
      ValidateStage,
      {
        provide: PipelineOrchestrator,
        useFactory: (
          database: DatabaseService,
          queue: JobQueue,
          core: CoreIngestPort,
          events: PipeEventsPort,
          audit: PipeAuditPort,
          scan: ScanStage,
          register: RegisterStage,
          normalize: NormalizeStage,
          cleanup: CleanupStage,
          ocr: OcrStage,
          file: FileStage,
          classify: ClassifyStage,
          extract: ExtractStage,
          validate: ValidateStage,
        ) =>
          new PipelineOrchestrator(database.db, queue, core, events, audit, [
            scan,
            register,
            normalize,
            cleanup,
            ocr,
            classify,
            extract,
            validate,
            file,
          ]),
        inject: [
          DatabaseService,
          PIPE_JOB_QUEUE,
          CORE_INGEST_PORT,
          PIPE_EVENTS_PORT,
          PIPE_AUDIT_PORT,
          ScanStage,
          RegisterStage,
          NormalizeStage,
          CleanupStage,
          OcrStage,
          FileStage,
          ClassifyStage,
          ExtractStage,
          ValidateStage,
        ],
      },
    ];
    return {
      module: PipeModule,
      global: true,
      providers,
      exports: providers
        .map((p) => (typeof p === 'function' ? p : (p as { provide: unknown }).provide))
        .filter((t) => t !== CORE_INGEST_PORT) as never[],
    };
  }
}
