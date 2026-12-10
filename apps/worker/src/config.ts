/**
 * Minimal worker settings. To be folded into `@dms/config` (T0.04) by the integrator; kept local
 * so the worker has no dependency on unfinished packages.
 */
export interface WorkerConfig {
  /** Postgres URL for pg-boss (role `dms_worker`; needs USAGE/DML on schema `pgboss`). */
  databaseUrl: string | undefined;
  pgBossSchema: string;
  httpHost: string;
  httpPort: number;
  /** Comma-separated queue allowlist (`WORKER_QUEUES`); empty = all registered queues. */
  queues: string[];
}

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const port = Number(env['WORKER_HTTP_PORT'] ?? 3001);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid WORKER_HTTP_PORT: ${env['WORKER_HTTP_PORT']}`);
  return {
    databaseUrl: env['WORKER_DATABASE_URL'] ?? env['DATABASE_URL'],
    pgBossSchema: env['PGBOSS_SCHEMA'] ?? 'pgboss',
    httpHost: env['WORKER_HTTP_HOST'] ?? '0.0.0.0',
    httpPort: port,
    queues: (env['WORKER_QUEUES'] ?? '')
      .split(',')
      .map((q) => q.trim())
      .filter(Boolean),
  };
}
