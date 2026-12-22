import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventEnvelope } from '@dms/contracts';
import { NotificationMailer, SlaService } from '@dms/core';
import type { Tx } from '@dms/db';
import { consumerQueue, markProcessed } from '@dms/events';
import { defineQueue } from '@dms/queue';
import { JobRegistry } from '../job-registry.js';

/** Per tenant, every minute (the pg-boss cron resolution): remind, mark overdue and escalate tasks by the Clock (T13.01). */
export const SLA_EVALUATE = defineQueue<{ at?: string }>('workflow.sla', { retryLimit: 1, expireInSeconds: 120 });
/** Outbox consumer: sends the email of a new notification (T13.02). */
export const NOTIFICATIONS_CONSUMER = consumerQueue('notifications');
export const NOTIFICATION_CONSUMER_EVENTS = ['notification.created'] as const;

@Injectable()
export class WorkflowJobs implements OnModuleInit {
  readonly #log = new Logger('WorkflowJobs');

  constructor(
    @Inject(JobRegistry) private readonly registry: JobRegistry,
    @Inject(SlaService) private readonly sla: SlaService,
    @Inject(NotificationMailer) private readonly mailer: NotificationMailer,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.registry.tenant(SLA_EVALUATE, async (job, trx) => {
      const r = await this.sla.evaluate(trx as Tx);
      if (r.reminded || r.overdue || r.escalated) this.#log.log(`${job.tenantId}: SLA reminded ${r.reminded}, overdue ${r.overdue}, escalated ${r.escalated}`);
    });
    await this.registry.tenantCron({ name: 'workflow-sla', cron: '* * * * *', target: SLA_EVALUATE, payloadFor: () => ({}) });
    await this.registry.tenant(
      NOTIFICATIONS_CONSUMER,
      async (job, trx) => {
        const env = job.payload.envelope as EventEnvelope;
        if (!(await markProcessed(trx as Tx, 'notifications', env))) return;
        const p = (env.payload ?? {}) as { notificationId?: string; email?: boolean };
        if (p.email && p.notificationId && env.tenantId) await this.mailer.deliver(trx as Tx, p.notificationId, env.tenantId);
      },
      { pollingIntervalSeconds: 0.5, batchSize: 5 },
    );
  }
}
