import { Injectable } from '@nestjs/common';
import { CLS_REQ, ClsService } from 'nestjs-cls';
import type { Principal } from '@dms/auth';
import type { TenantContext } from '@dms/db';
import { AppError } from '../platform/errors.js';
import type { ResolvedTenant } from '../tenancy/types.js';

const TENANT = 'dms.tenant';
const PRINCIPAL = 'dms.principal';
const SCOPE = 'dms.scope';
const OPERATOR = 'dms.operator';

/** A platform operator authenticated on `platform.<base>` (T7.01). */
export interface PlatformOperator {
  subject: string;
  name: string;
  email: string | null;
  roles: string[];
}

export type HostScope = 'tenant' | 'platform' | 'none';

/** What audit rows record about the HTTP caller. */
export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
  traceparent: string | null;
}

interface ReqLike {
  ip?: string;
  socket?: { remoteAddress?: string };
  headers?: Record<string, string | string[] | undefined>;
}

const header = (req: ReqLike, name: string): string | null => {
  const v = req.headers?.[name];
  return (Array.isArray(v) ? v[0] : v) ?? null;
};

/**
 * Per-request (or per-job) context held in CLS: the Host tenant (set by tenant resolution, T0.13) and the
 * authenticated principal (T0.08). Services read the TenantContext from here, never from arguments.
 */
@Injectable()
export class RequestContext {
  constructor(private readonly cls: ClsService) {}

  get active(): boolean {
    return this.cls.isActive();
  }

  get requestId(): string | undefined {
    return this.cls.isActive() ? this.cls.getId() : undefined;
  }

  get tenant(): ResolvedTenant | undefined {
    return this.cls.isActive() ? this.cls.get<ResolvedTenant | undefined>(TENANT) : undefined;
  }

  set tenant(t: ResolvedTenant | undefined) {
    this.cls.set(TENANT, t);
  }

  get scope(): HostScope {
    return (this.cls.isActive() && this.cls.get<HostScope | undefined>(SCOPE)) || 'none';
  }

  set scope(s: HostScope) {
    this.cls.set(SCOPE, s);
  }

  get principal(): Principal | undefined {
    return this.cls.isActive() ? this.cls.get<Principal | undefined>(PRINCIPAL) : undefined;
  }

  set principal(p: Principal | undefined) {
    this.cls.set(PRINCIPAL, p);
  }

  get operator(): PlatformOperator | undefined {
    return this.cls.isActive() ? this.cls.get<PlatformOperator | undefined>(OPERATOR) : undefined;
  }

  set operator(o: PlatformOperator | undefined) {
    this.cls.set(OPERATOR, o);
  }

  /** Caller IP / user agent / traceparent of the current HTTP request (null fields in jobs and CLIs). */
  get client(): ClientInfo {
    const req = this.cls.isActive() ? this.cls.get<ReqLike | undefined>(CLS_REQ) : undefined;
    if (!req) return { ip: null, userAgent: null, traceparent: null };
    const ip = (req.ip ?? req.socket?.remoteAddress ?? null)?.replace(/^::ffff:/, '') ?? null;
    return { ip, userAgent: header(req, 'user-agent')?.slice(0, 512) ?? null, traceparent: header(req, 'traceparent') };
  }

  requireTenant(): ResolvedTenant {
    const t = this.tenant;
    if (!t) throw new AppError('TENANT_NOT_FOUND');
    return t;
  }

  requirePrincipal(): Principal {
    const p = this.principal;
    if (!p) throw new AppError('UNAUTHENTICATED');
    return p;
  }

  /** The TenantContext for Db.tx: Host tenant + current user (if any). */
  tenantContext(): TenantContext {
    const t = this.requireTenant();
    const p = this.principal;
    return p && p.tenantId === t.id ? { tenantId: t.id, userId: p.userId } : { tenantId: t.id };
  }

  /** Run `fn` in a fresh CLS context for a tenant (jobs, CLIs, tests). */
  runForTenant<T>(tenant: ResolvedTenant, fn: () => Promise<T>, principal?: Principal): Promise<T> {
    return this.cls.run(async () => {
      this.tenant = tenant;
      this.scope = 'tenant';
      if (principal) this.principal = principal;
      return fn();
    });
  }
}
