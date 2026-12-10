import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { defineQueue } from '@dms/queue';
import { JobRegistry } from '../job-registry.js';

export const HEARTBEAT_QUEUE = defineQueue<Record<string, never>>('platform.heartbeat', {
  platform: true,
  policy: 'singleton',
  retryLimit: 0,
  expireInSeconds: 30,
  deleteAfterSeconds: 3600,
});

/**
 * Phase 0 smoke job: a platform cron every minute proves schedule -> queue -> worker end to end.
 * `lastBeatAt` is visible in logs; replaced by real platform crons (metering, fan-outs) later.
 */
@Injectable()
export class HeartbeatJob implements OnModuleInit {
  private readonly logger = new Logger('Heartbeat');
  lastBeatAt: Date | undefined;

  constructor(@Inject(JobRegistry) private readonly registry: JobRegistry) {}

  async onModuleInit(): Promise<void> {
    await this.registry.platformCron(HEARTBEAT_QUEUE, '* * * * *', {}, async () => {
      this.lastBeatAt = new Date();
      this.logger.debug(`heartbeat ${this.lastBeatAt.toISOString()}`);
    });
  }
}
