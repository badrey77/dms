import { Injectable, Logger } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { RequestContext } from '../context/request-context.js';
import { TenantDb } from '../platform/database.js';
import { ViewDedupe } from './view-dedupe.js';

export type AuditActorType = 'user' | 'service' | 'system' | 'platform_operator';

export interface AuditActor {
  type: AuditActorType;
  id: string | null;
  onBehalfOf?: string | null;
}

export interface AuditInput {
  /** `<resource>.<verb_snake>`, e.g. `document.checked_out`. */
  action: string;
  resourceType: string;
  resourceId?: string | null;
  /** Set for every document-related event (drives `GET /documents/{id}/activity`). */
  documentId?: string | null;
  versionNo?: number | null;
  outcome?: 'success' | 'denied' | 'error';
  details?: Record<string, unknown>;
  /** Defaults to the request principal, else `system`. */
  actor?: AuditActor;
}

/** Document view dedupe window (D-11): one `document.viewed` per user, document and version per 30 min. */
export const VIEW_DEDUPE_MS = 30 * 60_000;

/**
 * Audit v0 (T1.03, D-11). Rows are written synchronously:
 * - `record(trx, …)` in the business transaction (rolled back with it);
 * - `recordDenied(…)` / `recordStandalone(…)` in their own short transaction (denials survive the failed request);
 * - `recordView(…)` deduplicated in process (per instance), in its own transaction.
 * The tenant comes from the transaction (`app_current_tenant()`), so the same code works in jobs.
 */
@Injectable()
export class AuditService {
  readonly #log = new Logger('AuditService');
  readonly views = new ViewDedupe(VIEW_DEDUPE_MS);

  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
  ) {}

  actorFromContext(): AuditActor {
    const p = this.ctx.principal;
    return p ? { type: 'user', id: p.userId } : { type: 'system', id: null };
  }

  async record(trx: Tx, input: AuditInput): Promise<void> {
    const actor = input.actor ?? this.actorFromContext();
    const client = this.ctx.client;
    await trx
      .insertInto('audit_event')
      .values({
        tenant_id: sql<string>`app_current_tenant()`,
        id: newId(),
        actor_type: actor.type,
        actor_id: actor.id,
        on_behalf_of: actor.onBehalfOf ?? null,
        action: input.action,
        resource_type: input.resourceType,
        resource_id: input.resourceId ?? null,
        document_id: input.documentId ?? null,
        version_no: input.versionNo ?? null,
        outcome: input.outcome ?? 'success',
        request_id: this.ctx.requestId ?? null,
        ip: client.ip,
        user_agent: client.userAgent,
        details: JSON.stringify(input.details ?? {}),
      })
      .execute();
    if (input.documentId && input.action !== 'document.viewed') this.views.touch(await this.tenantKey(trx), input.documentId);
  }

  /** In its own transaction (the request's own transaction may roll back). Never throws. */
  async recordStandalone(input: AuditInput): Promise<void> {
    try {
      await this.db.tx((trx) => this.record(trx, input));
    } catch (e) {
      this.#log.error(`audit write failed for ${input.action}: ${(e as Error).message}`);
    }
  }

  /** A denied attempt (authorization failure): separate tx, outcome `denied`. */
  recordDenied(input: Omit<AuditInput, 'outcome'>): Promise<void> {
    return this.recordStandalone({ ...input, outcome: 'denied' });
  }

  /**
   * Page, image and text views (D-11): one `document.viewed` per user, document and version per 30 min, unless
   * something else happened to the document in between (then the next view is recorded again).
   * Returns whether a row was written.
   */
  async recordView(input: { documentId: string; versionNo: number | null; details?: Record<string, unknown> }): Promise<boolean> {
    const tenant = this.ctx.tenant?.id ?? 'none';
    const actor = this.actorFromContext();
    if (!this.views.shouldRecord(tenant, actor.id ?? 'system', input.documentId, input.versionNo)) return false;
    await this.recordStandalone({
      action: 'document.viewed',
      resourceType: 'document',
      resourceId: input.documentId,
      documentId: input.documentId,
      versionNo: input.versionNo,
      details: input.details ?? {},
      actor,
    });
    return true;
  }

  private async tenantKey(trx: Tx): Promise<string> {
    const t = this.ctx.tenant?.id;
    if (t) return t;
    const r = await sql<{ t: string | null }>`select app_current_tenant()::text as t`.execute(trx);
    return r.rows[0]?.t ?? 'none';
  }
}
