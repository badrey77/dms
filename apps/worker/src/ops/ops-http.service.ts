import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import type { JobQueue } from '@dms/queue';
import type { WorkerConfig } from '../config.js';
import { JOB_QUEUE, WORKER_CONFIG } from '../tokens.js';
import { WorkerMetrics } from './metrics.js';
import { close, createOpsServer, listen } from './ops-server.js';

/** Starts `/healthz` + `/metrics` with the application context and stops it on shutdown. */
@Injectable()
export class OpsHttpService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('OpsHttp');
  private server: Server | undefined;
  address: AddressInfo | undefined;

  constructor(
    @Inject(WORKER_CONFIG) private readonly config: WorkerConfig,
    @Inject(JOB_QUEUE) private readonly queue: JobQueue,
    @Inject(WorkerMetrics) private readonly metrics: WorkerMetrics,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.metrics.attachQueue(this.queue);
    this.server = createOpsServer({
      registry: this.metrics.registry,
      checks: {
        queue: async () => {
          await this.queue.stats();
        },
      },
    });
    this.address = await listen(this.server, this.config.httpPort, this.config.httpHost);
    this.logger.log(`ops endpoints on http://${this.address.address}:${this.address.port} (/healthz, /metrics)`);
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.server) await close(this.server);
  }
}
