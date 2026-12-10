import { loadConfig } from '@dms/config';
import { createLogger, startTracing } from '@dms/observability';

// Tracing first, so the http/pg instrumentations patch modules before the app loads them.
const env = loadConfig();
const tracing = startTracing({ service: env.SERVICE_NAME, otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT });
const logger = createLogger({ service: env.SERVICE_NAME, level: env.LOG_LEVEL });

const { createApp } = await import('./bootstrap.js');
const app = await createApp({ env, logger });
await app.listen(env.PORT, '0.0.0.0');
logger.info({ port: env.PORT }, 'dms api listening');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    void app.close().finally(() => tracing.shutdown());
  });
}
