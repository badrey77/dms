import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { Env } from '@dms/config';
import { Db, type Tx, type TxOptions } from '@dms/db';
import { RequestContext } from '../context/request-context.js';
import { ENV } from './tokens.js';

/** Owns the tenant-role pool (`DATABASE_URL`, dms_api or dms_worker). */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly db: Db;

  constructor(@Inject(ENV) env: Env) {
    this.db = Db.connect({ connectionString: env.DATABASE_URL, max: env.DATABASE_POOL_MAX, applicationName: env.SERVICE_NAME });
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.destroy();
  }
}

/**
 * Db.tx bound to the current request's TenantContext (from CLS). The way services run tenant queries:
 * `this.tenantDb.tx(trx => ...)`. Fails with TENANT_NOT_FOUND when there is no tenant in context.
 */
@Injectable()
export class TenantDb {
  constructor(
    private readonly database: DatabaseService,
    private readonly ctx: RequestContext,
  ) {}

  tx<T>(fn: (trx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    return this.database.db.tx(this.ctx.tenantContext(), fn, opts);
  }

  read<T>(fn: (trx: Tx) => Promise<T>): Promise<T> {
    return this.tx(fn, { readOnly: true });
  }
}
