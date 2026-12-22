import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import type { Principal } from '@dms/auth';
import { INGEST_ADMIN_PERMISSION } from '@dms/contracts';
import { AuthorizationService } from '../iam/authorization.service.js';
import { RequestContext } from '../context/request-context.js';
import { DatabaseService, TenantDb } from '../platform/database.js';
import type { ResolvedTenant } from '../tenancy/types.js';
import { REALTIME_CHANNEL, type RealtimeNotice } from './realtime.notifier.js';

/** What a stream client receives (SSE `event:` name and JSON `data:`). Thin: ids only, the client re-reads. */
export type RealtimeMessage =
  | { event: 'ingest.updated'; data: { jobId: string; kind: 'stage_changed' | 'completed' | 'failed'; stage: string | null; status: string | null; documentId: string | null } }
  | { event: 'batch.updated'; data: { batchId: string; status: string } }
  | { event: 'review.updated'; data: { reviewItemId: string; documentId: string; kind: string; status: string } }
  | { event: 'task.updated'; data: { taskId: string; documentId: string; kind: string; status: string } }
  | { event: 'notification.created'; data: { notificationId: string } }
  | { event: 'document.changed'; data: { documentId: string; folderIds: string[]; type: string } }
  | { event: 'folder.changed'; data: { folderId: string; parentIds: string[]; type: string } }
  | { event: 'resync'; data: { reason: string } };

export interface RealtimeSubscriber {
  tenant: ResolvedTenant;
  principal: Principal;
  send(m: RealtimeMessage): void;
}

const FLUSH_MS = 150;
const MAX_PENDING = 500;

interface Entry {
  sub: RealtimeSubscriber;
  pending: Map<string, RealtimeNotice>;
  timer: NodeJS.Timeout | undefined;
}

/**
 * Realtime fan-out (T8.01, D-37), one instance per API replica. Listens to `NOTIFY dms_realtime` (started with the first
 * stream, stopped with the last) and delivers each notice only to the streams of ITS tenant, and then only if that
 * stream's user may see it: ingest updates go to the submitter and to `admin.pipeline` holders; document and folder
 * hints need READ_META on the resource's ACL (readable ACL ids of the user, 60 s cache with NOTIFY invalidation).
 * Notices are coalesced per resource for 150 ms. After a listener reconnect (notifications may have been missed) every
 * stream gets `resync`.
 */
@Injectable()
export class RealtimeHub implements OnApplicationShutdown {
  readonly #log = new Logger('RealtimeHub');
  readonly #byTenant = new Map<string, Set<Entry>>();
  #stop: (() => Promise<void>) | undefined;
  #starting: Promise<void> | undefined;
  #count = 0;
  /** Notices received from the channel (tests). */
  received = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
  ) {}

  get connections(): number {
    return this.#count;
  }

  async subscribe(sub: RealtimeSubscriber): Promise<() => void> {
    const entry: Entry = { sub, pending: new Map(), timer: undefined };
    let set = this.#byTenant.get(sub.tenant.id);
    if (!set) this.#byTenant.set(sub.tenant.id, (set = new Set()));
    set.add(entry);
    this.#count += 1;
    try {
      await this.ensureListening();
    } catch (e) {
      this.unsubscribe(entry);
      throw e;
    }
    return () => this.unsubscribe(entry);
  }

  private unsubscribe(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    const set = this.#byTenant.get(entry.sub.tenant.id);
    if (!set?.delete(entry)) return;
    if (!set.size) this.#byTenant.delete(entry.sub.tenant.id);
    this.#count -= 1;
    if (this.#count === 0) void this.stopListening();
  }

  private ensureListening(): Promise<void> {
    if (this.#stop) return Promise.resolve();
    this.#starting ??= this.database.db
      .listen(
        REALTIME_CHANNEL,
        (payload) => this.onPayload(payload),
        () => this.resyncAll('listener reconnected'),
      )
      .then((stop) => {
        this.#stop = stop;
      })
      .finally(() => {
        this.#starting = undefined;
      });
    return this.#starting;
  }

  private async stopListening(): Promise<void> {
    const stop = this.#stop;
    this.#stop = undefined;
    await stop?.().catch(() => undefined);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stopListening();
  }

  private resyncAll(reason: string): void {
    for (const set of this.#byTenant.values()) for (const e of set) e.sub.send({ event: 'resync', data: { reason } });
  }

  /** A raw payload from the channel (public for tests). */
  onPayload(payload: string): void {
    this.received += 1;
    let n: RealtimeNotice;
    try {
      n = JSON.parse(payload) as RealtimeNotice;
    } catch {
      return;
    }
    const set = this.#byTenant.get(n.t);
    if (!set) return;
    const key = n.k === 'ingest' ? `i:${n.j}` : n.k === 'batch' ? `b:${n.b}` : n.k === 'document' ? `d:${n.d}` : n.k === 'review' ? `r:${n.r}` : n.k === 'task' ? `t:${n.i}` : n.k === 'notification' ? `n:${n.n}` : `f:${n.f}`;
    for (const e of set) {
      // Cheap, DB-free checks first: an ingest update is for the submitter and pipeline admins only.
      if ((n.k === 'ingest' || n.k === 'batch') && n.u !== e.sub.principal.userId && !canSeeAllIngest(e.sub.principal)) continue;
      // Review updates go to reviewers only (the ACL check follows at flush).
      if (n.k === 'review' && !e.sub.principal.permissions.includes('review.process')) continue;
      // Task updates go to the assignees (a user, members of the group, holders of the role) and the claimer.
      if (n.k === 'notification' && n.u !== e.sub.principal.userId) continue;
      if (n.k === 'task') {
        const p = e.sub.principal;
        const holds = (type: string, id: string) => (type === 'user' ? id === p.userId : type === 'group' ? p.groupIds.includes(id) : p.roleIds.includes(id));
        if (!(n.c === p.userId || holds(n.at, n.ai) || (n.pt && n.pi && holds(n.pt, n.pi)))) continue;
      }
      if (e.pending.size >= MAX_PENDING) {
        e.pending.clear();
        e.sub.send({ event: 'resync', data: { reason: 'too many changes' } });
        continue;
      }
      e.pending.set(key, n);
      e.timer ??= setTimeout(() => void this.flush(e), FLUSH_MS);
    }
  }

  private async flush(e: Entry): Promise<void> {
    e.timer = undefined;
    const notices = [...e.pending.values()];
    e.pending.clear();
    let readable: Set<string> | undefined;
    try {
      if (notices.some((n) => n.k !== 'ingest' && n.k !== 'batch' && n.k !== 'notification')) {
        const { principal, tenant } = e.sub;
        readable = new Set(
          await this.ctx.runForTenant(
            tenant,
            () => this.db.read((trx) => this.authz.readableAclIds(trx, this.authz.principalSetOf(principal))),
            principal,
          ),
        );
      }
    } catch (err) {
      this.#log.warn(`ACL lookup failed, asking the client to resync: ${(err as Error).message}`);
      e.sub.send({ event: 'resync', data: { reason: 'visibility unavailable' } });
      return;
    }
    for (const n of notices) {
      if (n.k === 'ingest') {
        e.sub.send({ event: 'ingest.updated', data: { jobId: n.j, kind: n.e, stage: n.s ?? null, status: n.st ?? n.e, documentId: n.d ?? null } });
      } else if (n.k === 'batch') {
        e.sub.send({ event: 'batch.updated', data: { batchId: n.b, status: n.st } });
      } else if (n.k === 'task') {
        // A holder of the task always hears of it: a workflow grant (delegation, escalation) makes the document readable, and a task
        // that just left them (previous assignee) may no longer be.
        const { principal: p } = e.sub;
        const direct = n.c === p.userId || (n.at === 'user' && n.ai === p.userId) || (n.pt === 'user' && n.pi === p.userId);
        if (direct || readable?.has(n.a)) e.sub.send({ event: 'task.updated', data: { taskId: n.i, documentId: n.d, kind: n.e, status: n.st } });
      } else if (n.k === 'notification') {
        e.sub.send({ event: 'notification.created', data: { notificationId: n.n } });
      } else if (n.k === 'review') {
        if (readable?.has(n.a)) e.sub.send({ event: 'review.updated', data: { reviewItemId: n.r, documentId: n.d, kind: n.e, status: n.st } });
      } else if (readable?.has(n.a)) {
        e.sub.send(
          n.k === 'document'
            ? { event: 'document.changed', data: { documentId: n.d, folderIds: n.f, type: n.e } }
            : { event: 'folder.changed', data: { folderId: n.f, parentIds: n.p, type: n.e } },
        );
      }
    }
  }
}

function canSeeAllIngest(p: Principal): boolean {
  return p.permissions.includes(INGEST_ADMIN_PERMISSION) || p.permissions.includes('ingest.admin');
}
