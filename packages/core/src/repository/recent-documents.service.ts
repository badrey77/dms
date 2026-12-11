import { Injectable, Logger } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { sql } from '@dms/db';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';

/** A user and document are written at most once per this window per API instance (page scrolling is many reads). */
export const RECENT_TOUCH_THROTTLE_MS = 60_000;
/** Rows kept per user (the API lists at most 50). */
export const RECENT_KEEP_PER_USER = 200;

/**
 * Recent documents (T3.02): `recent_document` is touched by every content view or download
 * (`DocumentAccessService.recordView` / `recordDownload`) in its own short transaction (like view audits, it
 * survives a failed stream) and never throws. Listing is `DocumentsService.recent` (rights filtered at read time).
 */
@Injectable()
export class RecentDocumentsService {
  readonly #log = new Logger('RecentDocuments');
  readonly #last = new Map<string, number>();

  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
  ) {}

  async touch(documentId: string, versionNo: number | null): Promise<void> {
    const userId = this.ctx.principal?.userId;
    const tenantId = this.ctx.tenant?.id;
    if (!userId || !tenantId) return;
    const key = `${tenantId}:${userId}:${documentId}:${versionNo ?? ''}`;
    const t = Date.now();
    const prev = this.#last.get(key);
    if (prev !== undefined && t - prev < RECENT_TOUCH_THROTTLE_MS) return;
    this.#last.delete(key);
    this.#last.set(key, t);
    while (this.#last.size > 20_000) {
      const oldest = this.#last.keys().next().value;
      if (oldest === undefined) break;
      this.#last.delete(oldest);
    }
    try {
      await this.db.tx(async (trx) => {
        await trx
          .insertInto('recent_document')
          .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), user_id: userId, document_id: documentId, last_version_no: versionNo })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'user_id', 'document_id']).doUpdateSet({ viewed_at: sql<Date>`now()`, last_version_no: versionNo }),
          )
          .execute();
        await sql`
          delete from recent_document
           where user_id = ${userId}::uuid
             and id in (select id from recent_document where user_id = ${userId}::uuid
                         order by viewed_at desc, id desc offset ${RECENT_KEEP_PER_USER})`.execute(trx);
      });
    } catch (e) {
      this.#log.warn(`recent_document touch failed: ${(e as Error).message}`);
    }
  }
}
