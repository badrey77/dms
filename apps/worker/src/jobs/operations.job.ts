import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { OPERATION_RUN, OperationsService } from '@dms/core';
import { JobRegistry } from '../job-registry.js';

/** Bulk operations (T6.03): `operation.run` runs each item as the requester through the single-document services. */
@Injectable()
export class OperationJobs implements OnModuleInit {
  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(OperationsService) private readonly operations: OperationsService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Manages its own short transactions (one per item) and sets the requester's principal itself.
    await this.registry.tenantManaged(OPERATION_RUN, (job) => this.operations.run(job.tenantId, job.payload.operationId), { localConcurrency: 2, perTenantConcurrency: 1 });
  }
}
