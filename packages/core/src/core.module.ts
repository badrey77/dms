import { randomUUID } from 'node:crypto';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { ClsModule } from 'nestjs-cls';
import type { Env } from '@dms/config';
import { RequestContext } from './context/request-context.js';
import { DatabaseService, TenantDb } from './platform/database.js';
import { IdempotencyService } from './platform/idempotency.service.js';
import { OutboxService } from './platform/outbox.service.js';
import { ENV } from './platform/tokens.js';
import { AuditLogModule } from './audit/audit-log.module.js';
import { AuditModule } from './audit/audit.module.js';
import { IamModule } from './iam/iam.module.js';
import { RepositoryModule } from './repository/repository.module.js';
import { MetadataModule } from './metadata/metadata.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { SearchModule } from './search/search.module.js';
import { AnnotationsModule } from './annotations/annotations.module.js';
import { WorkflowModule } from './workflow/workflow.module.js';
import { RecordsModule } from './records/records.module.js';
import { TenancyModule } from './tenancy/tenancy.module.js';

export interface CoreModuleOptions {
  env: Env;
  /** `http` mounts the CLS middleware (request id from X-Request-Id); `standalone` for workers and CLIs. */
  mode: 'http' | 'standalone';
}

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

@Global()
@Module({})
class CorePlatformModule {}

/** The shared Nest library used by apps/api and apps/worker (D-05). */
@Module({})
export class CoreModule {
  static forRoot(opts: CoreModuleOptions): DynamicModule {
    return {
      module: CoreModule,
      global: true,
      imports: [
        ClsModule.forRoot({
          global: true,
          middleware:
            opts.mode === 'http'
              ? {
                  mount: true,
                  generateId: true,
                  idGenerator: (req: { headers: Record<string, string | string[] | undefined> }) => {
                    const h = req.headers['x-request-id'];
                    const v = Array.isArray(h) ? h[0] : h;
                    return v && REQUEST_ID_RE.test(v) ? v : randomUUID();
                  },
                }
              : undefined,
        }),
        { module: CorePlatformModule, global: true, providers: [{ provide: ENV, useValue: opts.env }, DatabaseService, TenantDb, RequestContext, OutboxService, IdempotencyService], exports: [ENV, DatabaseService, TenantDb, RequestContext, OutboxService, IdempotencyService] },
        TenancyModule,
        IamModule,
        AuditModule,
        RepositoryModule,
        MetadataModule,
        SearchModule,
        RealtimeModule,
        AnnotationsModule,
        WorkflowModule,
        RecordsModule,
        AuditLogModule,
      ],
      exports: [TenancyModule, IamModule, AuditModule, RepositoryModule, MetadataModule, SearchModule, RealtimeModule, AnnotationsModule, WorkflowModule, RecordsModule, AuditLogModule],
    };
  }
}
