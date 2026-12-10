import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions';
import { trace } from '@opentelemetry/api';

export interface TracingConfig {
  service: string;
  /** OTLP/HTTP endpoint, e.g. http://otel-collector:4318. Tracing stays off when unset. */
  otlpEndpoint?: string;
}

let sdk: NodeSDK | undefined;

/**
 * Start OpenTelemetry (HTTP + pg instrumentation, W3C traceparent propagation). Call before the app
 * imports `http`/`pg` so the instrumentation patches apply. No-op without an endpoint.
 */
export function startTracing(cfg: TracingConfig): { shutdown: () => Promise<void> } {
  if (!cfg.otlpEndpoint || sdk) return { shutdown: async () => undefined };
  sdk = new NodeSDK({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: cfg.service }),
    traceExporter: new OTLPTraceExporter({ url: `${cfg.otlpEndpoint.replace(/\/$/, '')}/v1/traces` }),
    instrumentations: [new HttpInstrumentation(), new PgInstrumentation()],
  });
  sdk.start();
  return {
    shutdown: async () => {
      await sdk?.shutdown();
      sdk = undefined;
    },
  };
}

/** Current trace id, for log correlation. */
export function currentTraceId(): string | undefined {
  const span = trace.getActiveSpan();
  const id = span?.spanContext().traceId;
  return id && !/^0+$/.test(id) ? id : undefined;
}
