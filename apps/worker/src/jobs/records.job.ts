import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventEnvelope } from '@dms/contracts';
import { HoldsService, RETENTION_RECOMPUTE, RecordsService, RetentionService } from '@dms/core';
import type { Tx } from '@dms/db';
import { consumerQueue, markProcessed } from '@dms/events';
import { defineQueue } from '@dms/queue';
import { JobRegistry } from '../job-registry.js';

/** Per tenant, every 5 minutes: add the documents that entered a hold's scope since (T14.04). Add-only. */
export const HOLDS_RECONCILE = defineQueue<{ holdId?: string }>('holds.reconcile', { retryLimit: 1, expireInSeconds: 600 });
/** Outbox consumer: re-evaluates the retention clock and the holds of the document an event is about (T14.02, T14.04). */
export const RECORDS_CONSUMER = consumerQueue('records');

@Injectable()
export class RecordsJobs implements OnModuleInit {
  readonly #log = new Logger('RecordsJobs');

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(HoldsService) private readonly holds: HoldsService,
    @Inject(RetentionService) private readonly retention: RetentionService,
    @Inject(RecordsService) private readonly records: RecordsService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenant(HOLDS_RECONCILE, async (job, trx) => {
      const holdId = job.payload.holdId;
      if (holdId) {
        await this.holds.reconcileHold(trx as Tx, holdId, { prune: false });
        return;
      }
      const r = await this.holds.reconcileAll(trx as Tx);
      if (r.added) this.#log.log(`${job.tenantId}: holds reconciled, ${r.added} documents newly held`);
    });
    await this.registry.tenantCron({ name: 'holds-reconcile', cron: '*/5 * * * *', target: HOLDS_RECONCILE, payloadFor: () => ({}) });
    await this.registry.tenant(RETENTION_RECOMPUTE, async (job, trx) => {
      const changed = await this.retention.recomputeScope(trx as Tx, job.payload.scope);
      this.#log.log(`${job.tenantId}: retention recomputed for ${job.payload.scope.kind}, ${changed} documents changed`);
    });
    await this.registry.tenant(
      RECORDS_CONSUMER,
      async (job, trx) => {
        const env = job.payload.envelope as EventEnvelope;
        if (!(await markProcessed(trx as Tx, 'records', env))) return;
        await this.records.handleEvent(trx as Tx, env);
      },
      { pollingIntervalSeconds: 0.5, batchSize: 5 },
    );
  }
}
