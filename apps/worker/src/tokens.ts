/** DI tokens. Always inject by token (no reliance on emitDecoratorMetadata). */
export const WORKER_CONFIG = Symbol('WORKER_CONFIG');
/** `JobQueue` from @dms/queue. */
export const JOB_QUEUE = Symbol('JOB_QUEUE');
/** `TenantTxRunner` from @dms/queue, implemented by @dms/db `Db` (integrator wires it). */
export const TENANT_TX_RUNNER = Symbol('TENANT_TX_RUNNER');
/** `ActiveTenantProvider` from @dms/queue, implemented by core/tenancy (integrator wires it). */
export const ACTIVE_TENANT_PROVIDER = Symbol('ACTIVE_TENANT_PROVIDER');
