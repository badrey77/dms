import { Injectable } from '@nestjs/common';
import { sql, type Tx } from '@dms/db';

/**
 * Time source of the workflow runtime (T13.01). Everything that decides "is it due yet" asks the Clock, never `Date.now()`.
 * `SystemClock` is the real time; `DevClock` (env DEV_CLOCK=1) adds a per-tenant offset kept in `dev_clock`, so the API and
 * the worker see the same shifted time. Tests pass a `FixedClock`.
 */
export abstract class Clock {
  abstract now(trx: Tx): Promise<Date>;
}

@Injectable()
export class SystemClock extends Clock {
  override now(): Promise<Date> {
    return Promise.resolve(new Date());
  }
}

@Injectable()
export class FixedClock extends Clock {
  constructor(public at: Date = new Date()) {
    super();
  }
  override now(): Promise<Date> {
    return Promise.resolve(new Date(this.at));
  }
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

@Injectable()
export class DevClock extends Clock {
  override async now(trx: Tx): Promise<Date> {
    return new Date(Date.now() + (await this.offsetMs(trx)));
  }

  async offsetMs(trx: Tx): Promise<number> {
    const r = await trx.selectFrom('dev_clock').select('offset_ms').executeTakeFirst();
    return r ? Number(r.offset_ms) : 0;
  }

  async setOffset(trx: Tx, offsetMs: number): Promise<void> {
    await trx
      .insertInto('dev_clock')
      .values({ tenant_id: sql<string>`app_current_tenant()`, offset_ms: String(offsetMs) })
      .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ offset_ms: String(offsetMs), updated_at: sql<Date>`now()` }))
      .execute();
  }
}
