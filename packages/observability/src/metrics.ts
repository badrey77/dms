import { Counter, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * Labels that must never be attached to a metric: they are unbounded (one series per tenant, user or id)
 * and would explode Prometheus cardinality. Per-tenant numbers come from metering (D-38), not from metrics.
 */
export const FORBIDDEN_LABELS = ['tenantId', 'tenant_id', 'tenant', 'userId', 'user_id', 'documentId', 'requestId'];

function assertLabels(labels: readonly string[]): void {
  const bad = labels.filter((l) => FORBIDDEN_LABELS.includes(l));
  if (bad.length) throw new Error(`High-cardinality metric labels are not allowed: ${bad.join(', ')}`);
}

export class Metrics {
  readonly registry = new Registry();

  constructor(opts: { service: string; defaultMetrics?: boolean }) {
    this.registry.setDefaultLabels({ service: opts.service });
    if (opts.defaultMetrics !== false) collectDefaultMetrics({ register: this.registry });
  }

  counter<L extends string>(name: string, help: string, labelNames: readonly L[] = []): Counter<L> {
    assertLabels(labelNames);
    return new Counter({ name, help, labelNames, registers: [this.registry] });
  }

  histogram<L extends string>(
    name: string,
    help: string,
    labelNames: readonly L[] = [],
    buckets?: number[],
  ): Histogram<L> {
    assertLabels(labelNames);
    return new Histogram({ name, help, labelNames, registers: [this.registry], ...(buckets ? { buckets } : {}) });
  }

  /** Standard HTTP histogram: method, route template (never the raw URL), status. */
  httpServerDuration(): Histogram<'method' | 'route' | 'status'> {
    return this.histogram('http_server_duration_seconds', 'HTTP request duration', ['method', 'route', 'status'], [
      0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
    ]);
  }

  contentType(): string {
    return this.registry.contentType;
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}
