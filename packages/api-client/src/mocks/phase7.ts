import { http, HttpResponse, type HttpHandler } from 'msw';
import type {
  AuditEvent,
  IdpMapper,
  IdpOutput,
  PlanOutput,
  PlatformTenant,
  PlatformTenantDetail,
  PlatformVolume,
  QuotaOverrides,
  QuotaValues,
  SupportGrant,
  TenantUsage,
  UsageDayOutput,
  UsageMeterOutput,
} from '../generated/model';
import { problem, storage } from './common';
import { ctx, type Ctx } from './phase1';
import { permissionsOf } from './identity';

/**
 * Phase 7 mock routes (docs/planning/phase7-interfaces.md): the platform API (`/platform/v1`, any bearer token is an
 * operator) and the tenant administration API (`/api/v1/tenant`: settings, logo, usage, identity providers, support
 * access) plus the storage quota check on `POST /uploads`. State lives in this module and in localStorage
 * (`dms.mock.platform`), per origin: the console and the tenant apps are different origins, so a tenant created in the
 * console does not appear on its own subdomain here (the real-stack demo covers that).
 *
 * Knobs (localStorage): `dms.mock.quotaBytes` = storage limit of the current tenant (default: its plan);
 * `dms.mock.provisionMs` = Provisioning duration (default 1500; a slug containing `fail` ends in `failed`).
 */

const KEY = 'dms.mock.platform';
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const GB = 1024 ** 3;
const MB = 1024 ** 2;

export const MOCK_PLANS: PlanOutput[] = [
  {
    id: 'trial',
    name: 'Trial',
    description: '5 users, 5 GB, 1,000 OCR pages a month',
    quota: { storageBytes: 5 * GB, documents: 10_000, users: 5, ocrPagesPerMonth: 1000, maxFileBytes: 100 * MB, filesPerBatch: 20, ingestConcurrency: 2, apiRatePerMinute: 300 },
  },
  {
    id: 'standard',
    name: 'Standard',
    description: '100 users, 500 GB, 50,000 OCR pages a month',
    quota: { storageBytes: 500 * GB, documents: null, users: 100, ocrPagesPerMonth: 50_000, maxFileBytes: 500 * MB, filesPerBatch: 100, ingestConcurrency: 4, apiRatePerMinute: 1200 },
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    description: 'Unlimited users and documents, 5 TB',
    quota: { storageBytes: 5000 * GB, documents: null, users: null, ocrPagesPerMonth: null, maxFileBytes: 2 * GB, filesPerBatch: 500, ingestConcurrency: 8, apiRatePerMinute: 6000 },
  },
];

interface StoredTenant {
  /** Workspace default OCR language (T8.02); null/absent = the environment default. */
  ocrLanguage?: string | null;
  id: string;
  slug: string;
  name: string;
  plan: string;
  status: PlatformTenant['status'];
  createdAt: string;
  adminEmail: string | null;
  storageUsedBytes: number;
  users: number;
  documents: number;
  overrides: QuotaOverrides;
  suspendedAt: string | null;
  suspendedReason: string | null;
  provisionStartedAt?: number;
  provisionAttempts: number;
  provisionError: string | null;
  logo?: { contentType: string; dataBase64: string };
  idps: IdpOutput[];
}

interface State {
  tenants: StoredTenant[];
  grants: SupportGrant[];
  audit: AuditEvent[];
  volumes: PlatformVolume[];
  seq: number;
}

const STEPS = ['rows', 'realm', 'kms', 'seed', 'invite', 'active'];
const id = (n: number) => `0190f2a0-0000-7000-8000-${(0x7000000000 + n).toString(16).padStart(12, '0')}`;

function seed(): State {
  const t = (n: number, slug: string, name: string, plan: string, used: number, users: number, documents: number): StoredTenant => ({
    id: id(n),
    slug,
    name,
    plan,
    status: 'active',
    createdAt: '2026-09-01T08:00:00.000Z',
    adminEmail: `admin@${slug}.test`,
    storageUsedBytes: used,
    users,
    documents,
    overrides: {},
    suspendedAt: null,
    suspendedReason: null,
    provisionAttempts: 1,
    provisionError: null,
    idps: [],
  });
  return {
    tenants: [t(1, 'acme', 'Acme Corp', 'standard', 1.2 * GB, 12, 340), t(2, 'globex', 'Globex Inc', 'trial', 380 * MB, 3, 41)],
    grants: [
      {
        id: id(900),
        tenantId: id(1),
        tenantSlug: 'acme',
        reason: 'ticket 42',
        requestedAt: '2026-12-15T09:00:00.000Z',
        requestedBy: 'operator',
        requestedByName: 'Olga Operator',
        status: 'requested',
        startsAt: null,
        expiresAt: null,
        decidedAt: null,
        decidedByName: null,
      },
    ],
    audit: [],
    volumes: [
      { id: id(800), name: 'primary', role: 'primary', bucket: 'dms-primary', prefix: '', isDefault: true, status: 'active', tenantCount: 2, capacityBytes: 100 * GB, createdAt: '2026-09-01T08:00:00.000Z' },
      { id: id(801), name: 'renditions', role: 'derived', bucket: 'dms-renditions', prefix: '', isDefault: true, status: 'active', tenantCount: 2, capacityBytes: null, createdAt: '2026-09-01T08:00:00.000Z' },
    ] as PlatformVolume[],
    seq: 100,
  };
}

let state: State | undefined;

function load(): State {
  if (state) return state;
  try {
    const saved = storage().getItem(KEY);
    if (saved) state = JSON.parse(saved) as State;
  } catch {
    /* corrupt: start over */
  }
  state ??= seed();
  return state;
}

function save() {
  if (storage().getItem('dms.mock.persist') === '0') return;
  try {
    storage().setItem(KEY, JSON.stringify(state));
  } catch {
    /* in memory only */
  }
}

/** Test hook. */
export function resetMockPlatform() {
  state = undefined;
  storage().removeItem(KEY);
}

function provisionMs(): number {
  const v = Number(storage().getItem('dms.mock.provisionMs'));
  return Number.isFinite(v) && v >= 0 && storage().getItem('dms.mock.provisionMs') !== null ? v : 1500;
}

/** Provisioning finishes by itself (lazily, when read). */
function settle(t: StoredTenant): StoredTenant {
  if (t.status === 'provisioning' && t.provisionStartedAt !== undefined && Date.now() - t.provisionStartedAt >= provisionMs()) {
    if (t.slug.includes('fail') && t.provisionAttempts < 2) {
      t.status = 'failed';
      t.provisionError = 'realm: Keycloak Admin API unreachable';
    } else {
      t.status = 'active';
      t.provisionError = null;
    }
    save();
  }
  return t;
}

const planOf = (planId: string) => (MOCK_PLANS.find((p) => p.id === planId) ?? MOCK_PLANS[0]!).quota;

function effective(t: StoredTenant): QuotaValues {
  const base = { ...planOf(t.plan) } as QuotaValues;
  return { ...base, ...(t.overrides as Partial<QuotaValues>) };
}

function summary(t: StoredTenant): PlatformTenant {
  settle(t);
  return { id: t.id, slug: t.slug, name: t.name, plan: t.plan, status: t.status, domain: `${t.slug}.localhost`, createdAt: t.createdAt, storageUsedBytes: t.storageUsedBytes };
}

function detail(t: StoredTenant): PlatformTenantDetail {
  settle(t);
  const done = t.status === 'active' || t.status === 'suspended';
  const steps = done ? STEPS : t.status === 'failed' ? STEPS.slice(0, 2) : STEPS.slice(0, 1);
  return {
    ...summary(t),
    adminEmail: t.adminEmail,
    quota: effective(t),
    overrides: t.overrides,
    usage: usageOf(t, effective(t)),
    suspendedAt: t.suspendedAt,
    suspendedReason: t.suspendedReason,
    provisioning: { attempts: t.provisionAttempts, steps, error: t.provisionError },
  };
}

function usageHistory(t: StoredTenant, days: number): UsageDayOutput[] {
  const out: UsageDayOutput[] = [];
  const today = Date.now();
  for (let i = days - 1; i >= 0; i--) {
    const k = days - 1 - i;
    const day = iso(today - i * 86_400_000).slice(0, 10);
    const grow = 0.7 + (0.3 * k) / Math.max(1, days - 1);
    out.push({
      day,
      storageBytes: Math.round(t.storageUsedBytes * grow),
      documents: Math.round(t.documents * grow),
      usersTotal: t.users,
      activeUsers: Math.max(1, Math.round(t.users * (0.4 + ((k * 7) % 5) / 10))),
      ingestJobs: 5 + ((k * 13) % 40),
      ocrPages: 0,
      apiCalls: 800 + ((k * 211) % 1500),
    });
  }
  return out;
}

function audit(action: string, tenant: StoredTenant | null, details: Record<string, unknown> = {}) {
  const s = load();
  s.audit.unshift({
    id: id(++s.seq),
    occurredAt: iso(),
    action,
    actor: { type: 'user', id: 'operator', displayName: 'Olga Operator' },
    resourceType: 'tenant',
    resourceId: tenant?.id ?? null,
    details: { ...(tenant ? { slug: tenant.slug } : {}), ...details },
    outcome: 'success',
  } as unknown as AuditEvent);
}

const unauthorized = () => problem(401, 'UNAUTHENTICATED', 'Authentication required', 'Sign in to continue.');
const notFound = (what: string) => problem(404, 'NOT_FOUND', `${what} not found`, `${what} does not exist.`);

function operator(request: Request): Response | null {
  const h = request.headers.get('authorization') ?? '';
  return /^Bearer\s+\S+/.test(h) ? null : unauthorized();
}

const find = (tid: unknown) => load().tenants.find((t) => t.id === tid);

const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/;
const RESERVED = new Set(['platform', 'admin', 'api', 'auth', 'www', 'login']);

/* ---------------------------------------------------------------- tenant side */

function tenantOf(c: Ctx): StoredTenant {
  const s = load();
  let t = s.tenants.find((x) => x.slug === c.tenant.slug);
  if (!t) {
    t = {
      id: id(50 + s.tenants.length), slug: c.tenant.slug, name: c.tenant.name, plan: 'trial', status: 'active', createdAt: '2026-09-01T08:00:00.000Z',
      adminEmail: c.tenant.user.email, storageUsedBytes: 100 * MB, users: 3, documents: 20, overrides: {}, suspendedAt: null, suspendedReason: null,
      provisionAttempts: 1, provisionError: null, idps: [],
    };
    s.tenants.push(t);
  }
  return t;
}

const needsAdmin = () => problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.tenant permission.', { permission: 'admin.tenant' });

/** Tenant admin context: signed in, not suspended, holds `admin.tenant`. */
function adminCtx(request: Request): { c: Ctx; t: StoredTenant } | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  if (!permissionsOf(c.world.dir, c.me).includes('admin.tenant')) return needsAdmin();
  return { c, t: tenantOf(c) };
}

function quotaLimit(t: StoredTenant): QuotaValues {
  const q = effective(t);
  const knob = Number(storage().getItem('dms.mock.quotaBytes'));
  return Number.isFinite(knob) && knob > 0 ? { ...q, storageBytes: knob } : q;
}

function usageOf(t: StoredTenant, q: QuotaValues): TenantUsage {
  const plan = MOCK_PLANS.find((p) => p.id === t.plan) ?? MOCK_PLANS[0]!;
  return {
    plan: t.plan,
    planName: plan.name,
    quota: q,
    usage: { storageBytes: t.storageUsedBytes, documents: t.documents, users: t.users, ocrPagesThisMonth: 0 },
    meters: meters(t, q),
    warnAt: 0.8,
  };
}

function meters(t: StoredTenant, q: QuotaValues): UsageMeterOutput[] {
  const row = (metric: UsageMeterOutput['metric'], used: number, limit: number | null): UsageMeterOutput => {
    const ratio = limit ? used / limit : null;
    return { metric, used, limit, ratio, warning: ratio !== null && ratio >= 0.8 && ratio < 1, exceeded: ratio !== null && ratio >= 1 };
  };
  return [
    row('storageBytes', t.storageUsedBytes, q.storageBytes),
    row('documents', t.documents, q.documents),
    row('users', t.users, q.users),
    row('ocrPagesPerMonth', 0, q.ocrPagesPerMonth),
  ];
}

export function formatBytes(n: number): string {
  if (n >= GB) return `${+(n / GB).toFixed(1)} GB`;
  if (n >= MB) return `${+(n / MB).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function idpOf(t: StoredTenant, alias: unknown) {
  return t.idps.find((i) => i.alias === alias);
}

const tenantHandlers: HttpHandler[] = [
  // Storage quota on upload creation: answers only when over the limit, else falls through to the Phase 1 route.
  http.post('*/api/v1/uploads', async ({ request }) => {
    const c = ctx(request.clone());
    if (c instanceof Response) return undefined;
    const t = tenantOf(c);
    const q = quotaLimit(t);
    const body = (await request.clone().json().catch(() => null)) as { size?: number } | null;
    const size = body?.size ?? 0;
    if (q.maxFileBytes && size > q.maxFileBytes)
      return problem(422, 'QUOTA_EXCEEDED', 'Quota exceeded', `File size limit exceeded (${formatBytes(q.maxFileBytes)})`, {
        limit: { metric: 'maxFileBytes', limit: q.maxFileBytes, used: 0, requested: size },
      });
    if (q.storageBytes !== null && t.storageUsedBytes + size > q.storageBytes)
      return problem(422, 'QUOTA_EXCEEDED', 'Quota exceeded', `Storage quota exceeded (${formatBytes(q.storageBytes)})`, {
        limit: { metric: 'storageBytes', limit: q.storageBytes, used: t.storageUsedBytes, requested: size },
      });
    return undefined;
  }),

  http.get('*/api/v1/tenant', ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const { t } = a;
    return HttpResponse.json({
      slug: t.slug,
      name: a.c.tenant.name,
      domain: `${t.slug}.localhost`,
      plan: t.plan,
      status: 'active',
      ocrLanguage: t.ocrLanguage ?? null,
      branding: { hasLogo: !!t.logo, logoUrl: t.logo ? '/api/v1/tenant/logo' : null },
    });
  }),
  http.patch('*/api/v1/tenant', async ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const body = (await request.json()) as { name?: string; ocrLanguage?: string | null };
    if (!body.name?.trim() && body.ocrLanguage === undefined) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'name is required');
    if (body.name?.trim()) {
      a.c.tenant.name = body.name.trim();
      a.t.name = body.name.trim();
    }
    if (body.ocrLanguage !== undefined) a.t.ocrLanguage = body.ocrLanguage;
    save();
    return HttpResponse.json({ slug: a.t.slug, name: a.t.name, ocrLanguage: a.t.ocrLanguage ?? null, domain: `${a.t.slug}.localhost`, plan: a.t.plan, status: 'active', branding: { hasLogo: !!a.t.logo, logoUrl: a.t.logo ? '/api/v1/tenant/logo' : null } });
  }),
  http.get('*/api/v1/tenant/logo', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const t = tenantOf(c);
    if (!t.logo) return notFound('Logo');
    const bytes = Uint8Array.from(atob(t.logo.dataBase64), (ch) => ch.charCodeAt(0));
    return new HttpResponse(bytes, { headers: { 'Content-Type': t.logo.contentType } });
  }),
  http.put('*/api/v1/tenant/logo', async ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const body = (await request.json()) as { contentType: string; dataBase64: string };
    if (body.dataBase64.length > 350_000) return problem(413, 'FILE_TOO_LARGE', 'The logo is too large', 'Logos are limited to 256 KiB.');
    a.t.logo = body;
    save();
    return HttpResponse.json({ hasLogo: true, logoUrl: '/api/v1/tenant/logo' });
  }),
  http.delete('*/api/v1/tenant/logo', ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    delete a.t.logo;
    save();
    return new HttpResponse(null, { status: 204 });
  }),
  http.get('*/api/v1/tenant/usage', ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    return HttpResponse.json(usageOf(a.t, quotaLimit(a.t)));
  }),

  /* identity providers */
  http.get('*/api/v1/tenant/idps', ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    return HttpResponse.json({ items: a.t.idps });
  }),
  http.post('*/api/v1/tenant/idps/test', async ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const body = (await request.json()) as { config: { kind: string; issuer?: string } };
    return testResult(body.config.issuer ?? '');
  }),
  http.post('*/api/v1/tenant/idps', async ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const body = (await request.json()) as { alias: string; displayName: string; managesUsers?: boolean; config: Record<string, unknown> };
    if (idpOf(a.t, body.alias)) return problem(409, 'IDP_EXISTS', 'Identity provider exists', `The alias ${body.alias} is already used.`);
    const { clientSecret: _secret, ...config } = body.config;
    const idp: IdpOutput = {
      alias: body.alias,
      displayName: body.displayName,
      kind: body.config.kind as IdpOutput['kind'],
      enabled: true,
      managesUsers: body.managesUsers ?? false,
      syncStatus: 'synced',
      config,
      mappers: [],
    };
    a.t.idps.push(idp);
    save();
    return HttpResponse.json(idp, { status: 201 });
  }),
  http.get('*/api/v1/tenant/idps/:alias', ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    return idpOf(a.t, params.alias) ? HttpResponse.json(idpOf(a.t, params.alias)) : notFound('Identity provider');
  }),
  http.patch('*/api/v1/tenant/idps/:alias', async ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const idp = idpOf(a.t, params.alias);
    if (!idp) return notFound('Identity provider');
    const body = (await request.json()) as Partial<IdpOutput>;
    if (body.displayName !== undefined) idp.displayName = body.displayName;
    if (body.enabled !== undefined) idp.enabled = body.enabled;
    if (body.managesUsers !== undefined) idp.managesUsers = body.managesUsers;
    save();
    return HttpResponse.json(idp);
  }),
  http.delete('*/api/v1/tenant/idps/:alias', ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    if (!idpOf(a.t, params.alias)) return notFound('Identity provider');
    a.t.idps = a.t.idps.filter((i) => i.alias !== params.alias);
    save();
    return new HttpResponse(null, { status: 204 });
  }),
  http.put('*/api/v1/tenant/idps/:alias/mappers', async ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const idp = idpOf(a.t, params.alias);
    if (!idp) return notFound('Identity provider');
    idp.mappers = ((await request.json()) as { mappers: IdpMapper[] }).mappers;
    save();
    return HttpResponse.json(idp);
  }),
  http.post('*/api/v1/tenant/idps/:alias/test', ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const idp = idpOf(a.t, params.alias);
    if (!idp) return notFound('Identity provider');
    return testResult(String(idp.config.issuer ?? ''), false);
  }),

  /* support access (tenant admin) */
  http.get('*/api/v1/tenant/support-access', ({ request }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    expire();
    return HttpResponse.json({ items: load().grants.filter((g) => g.tenantId === a.t.id) });
  }),
  http.post('*/api/v1/tenant/support-access/:gid/:action', async ({ request, params }) => {
    const a = adminCtx(request);
    if (a instanceof Response) return a;
    const g = load().grants.find((x) => x.id === params.gid && x.tenantId === a.t.id);
    if (!g) return notFound('Support access request');
    const action = params.action;
    if (action === 'approve' || action === 'deny') {
      if (g.status !== 'requested') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'This request has already been decided.');
      if (action === 'approve') {
        const minutes = ((await request.json().catch(() => ({}))) as { durationMinutes?: number }).durationMinutes ?? 60;
        g.status = 'approved';
        g.startsAt = iso();
        g.expiresAt = iso(Date.now() + minutes * 60_000);
      } else g.status = 'denied';
    } else if (action === 'revoke') {
      if (g.status !== 'approved') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'Only an approved access can be revoked.');
      g.status = 'revoked';
    } else return notFound('Route');
    g.decidedAt = iso();
    g.decidedByName = a.c.user.displayName;
    save();
    return HttpResponse.json(g);
  }),
];

function testResult(issuer: string, unsavedStrict = true) {
  if (/unreachable|down|invalid/i.test(issuer)) {
    if (unsavedStrict) return problem(422, 'IDP_UNREACHABLE', 'Identity provider unreachable', `Could not read ${issuer}/.well-known/openid-configuration`);
    return HttpResponse.json({ ok: false, message: 'The discovery document could not be read (connection refused).', details: { issuer } });
  }
  return HttpResponse.json({ ok: true, message: 'Discovery document and signing keys reachable.', details: { issuer, jwks: true } });
}

function expire() {
  const s = load();
  for (const g of s.grants) if (g.status === 'approved' && g.expiresAt && Date.parse(g.expiresAt) < Date.now()) g.status = 'expired';
}

/* ---------------------------------------------------------------- platform side */

const P = '*/platform/v1';

const platformHandlers: HttpHandler[] = [
  http.get(`${P}/me`, ({ request }) => operator(request) ?? HttpResponse.json({ subject: 'operator', name: 'Olga Operator', email: 'operator@dms.localhost', roles: ['platform-operator'] })),
  http.get(`${P}/plans`, ({ request }) => operator(request) ?? HttpResponse.json({ items: MOCK_PLANS })),
  http.get(`${P}/tenants`, ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    const q = new URL(request.url).searchParams;
    const status = q.get('status');
    const text = q.get('q')?.toLowerCase();
    const items = load()
      .tenants.map(summary)
      .filter((t) => (!status || t.status === status) && (!text || t.slug.includes(text) || t.name.toLowerCase().includes(text)));
    return HttpResponse.json({ items });
  }),
  http.post(`${P}/tenants`, async ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    const body = (await request.json()) as { slug: string; name: string; plan?: string; adminEmail: string };
    if (!SLUG_RE.test(body.slug) || RESERVED.has(body.slug)) return problem(422, 'VALIDATION_FAILED', 'The request is invalid', 'The slug is invalid or reserved.', { errors: [{ path: 'slug', message: 'Invalid or reserved slug' }] });
    if (load().tenants.some((t) => t.slug === body.slug)) return problem(409, 'SLUG_TAKEN', 'Slug taken', `The slug ${body.slug} is already used.`);
    const s = load();
    const t: StoredTenant = {
      id: id(++s.seq), slug: body.slug, name: body.name, plan: body.plan ?? 'trial', status: 'provisioning', createdAt: iso(), adminEmail: body.adminEmail,
      storageUsedBytes: 0, users: 0, documents: 0, overrides: {}, suspendedAt: null, suspendedReason: null, provisionStartedAt: Date.now(), provisionAttempts: 1,
      provisionError: null, idps: [],
    };
    s.tenants.push(t);
    audit('tenant.created', t, { plan: t.plan });
    save();
    return HttpResponse.json(detail(t), { status: 202 });
  }),
  http.get(`${P}/tenants/:id`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    return t ? HttpResponse.json(detail(t)) : notFound('Tenant');
  }),
  http.patch(`${P}/tenants/:id`, async ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    if (!t) return notFound('Tenant');
    const body = (await request.json()) as { name?: string; plan?: string; quotaOverrides?: QuotaOverrides };
    if (body.name !== undefined) t.name = body.name;
    if (body.plan !== undefined) t.plan = body.plan;
    if (body.quotaOverrides !== undefined) t.overrides = body.quotaOverrides;
    audit('tenant.updated', t, { fields: Object.keys(body) });
    save();
    return HttpResponse.json(detail(t));
  }),
  http.post(`${P}/tenants/:id/suspend`, async ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    if (!t) return notFound('Tenant');
    if (t.status !== 'active') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'Only an active tenant can be suspended.');
    const { reason } = (await request.json()) as { reason: string };
    t.status = 'suspended';
    t.suspendedAt = iso();
    t.suspendedReason = reason;
    audit('tenant.suspended', t, { reason });
    save();
    return HttpResponse.json(detail(t));
  }),
  http.post(`${P}/tenants/:id/reactivate`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    if (!t) return notFound('Tenant');
    if (t.status !== 'suspended') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'Only a suspended tenant can be reactivated.');
    t.status = 'active';
    t.suspendedAt = null;
    t.suspendedReason = null;
    audit('tenant.reactivated', t);
    save();
    return HttpResponse.json(detail(t));
  }),
  http.post(`${P}/tenants/:id/retry-provisioning`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    if (!t) return notFound('Tenant');
    if (t.status !== 'failed') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'Only a failed provisioning can be retried.');
    t.status = 'provisioning';
    t.provisionStartedAt = Date.now();
    t.provisionAttempts += 1;
    audit('tenant.provisioning_retried', t);
    save();
    return HttpResponse.json(detail(t), { status: 202 });
  }),
  http.get(`${P}/tenants/:id/usage`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    return t ? HttpResponse.json({ items: usageHistory(t, 30) }) : notFound('Tenant');
  }),
  http.get(`${P}/tenants/:id/volumes`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    if (!find(params.id)) return notFound('Tenant');
    return HttpResponse.json({
      items: load().volumes.filter((v) => v.isDefault).map((v) => ({ role: v.role, assignedAt: '2026-09-01T08:00:00.000Z', volume: { id: v.id, name: v.name, role: v.role, bucket: v.bucket, prefix: v.prefix, isDefault: v.isDefault, status: v.status, createdAt: v.createdAt } })),
    });
  }),
  http.get(`${P}/volumes`, ({ request }) => operator(request) ?? HttpResponse.json({ items: load().volumes })),
  // Phase 10 (T10.24, T10.25): numbers per volume and tenant, editable capacity, last GC and scrub run per workspace.
  http.get(`${P}/volumes/stats`, ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    const s = load();
    const items = s.volumes.map((v, i) => {
      const tenants = s.tenants.map((t, j) => ({ tenantId: t.id, slug: t.slug, usedBytes: Math.round(t.storageUsedBytes * (i === 0 ? 1 : 0.15)), objectCount: t.documents * (i === 0 ? 3 : 4) + j }));
      const usedBytes = tenants.reduce((a, t) => a + t.usedBytes, 0);
      const cap = v.capacityBytes ?? null;
      return { volumeId: v.id, name: v.name, role: v.role, bucket: v.bucket, status: v.status, isDefault: v.isDefault, capacityBytes: cap, usedBytes, objectCount: tenants.reduce((a, t) => a + t.objectCount, 0), fillRatio: cap ? usedBytes / cap : null, tenants };
    });
    return HttpResponse.json({ items, totals: { usedBytes: items.reduce((a, v) => a + v.usedBytes, 0), objectCount: items.reduce((a, v) => a + v.objectCount, 0) }, generatedAt: iso() });
  }),
  http.patch(`${P}/volumes/:vid`, async ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const v = load().volumes.find((x) => x.id === params.vid);
    if (!v) return notFound('Volume');
    const body = (await request.json()) as { status?: PlatformVolume['status']; capacityBytes?: number | null };
    if (body.status === undefined && body.capacityBytes === undefined) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Give a status or a capacity.');
    if (body.capacityBytes !== undefined && body.capacityBytes !== null && (!Number.isInteger(body.capacityBytes) || body.capacityBytes < 0))
      return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'The capacity must be a whole number of bytes.', { errors: [{ path: 'capacityBytes', message: 'Must be a non-negative integer' }] });
    if (body.status !== undefined) v.status = body.status;
    if (body.capacityBytes !== undefined) v.capacityBytes = body.capacityBytes;
    save();
    return HttpResponse.json(v);
  }),
  http.get(`${P}/maintenance`, ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    const run = (kind: 'gc' | 'scrub', h: number, stats: Record<string, unknown>) => ({ id: id(700 + h), kind, status: 'ok', stats, error: null, startedAt: new Date(Date.now() - h * 3_600_000).toISOString(), finishedAt: new Date(Date.now() - h * 3_600_000 + 40_000).toISOString() });
    return HttpResponse.json({
      items: load().tenants.map((t, i) => ({ tenantId: t.id, slug: t.slug, gc: run('gc', 6 + i, { candidates: 12, deleted: 12 - i, bytes: 4_200_000, graceHours: 24 }), scrub: i === 0 ? run('scrub', 30, { checked: 50, mismatches: [], missing: [] }) : null })),
    });
  }),
  http.get(`${P}/support-grants`, ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    expire();
    const status = new URL(request.url).searchParams.get('status');
    return HttpResponse.json({ items: load().grants.filter((g) => !status || g.status === status) });
  }),
  http.post(`${P}/tenants/:id/support-grants`, async ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const t = find(params.id);
    if (!t) return notFound('Tenant');
    const { reason } = (await request.json()) as { reason: string };
    const s = load();
    const g: SupportGrant = {
      id: id(++s.seq), tenantId: t.id, tenantSlug: t.slug, reason, requestedAt: iso(), requestedBy: 'operator', requestedByName: 'Olga Operator',
      status: 'requested', startsAt: null, expiresAt: null, decidedAt: null, decidedByName: null,
    };
    s.grants.unshift(g);
    audit('support_access.requested', t, { reason });
    save();
    return HttpResponse.json(g, { status: 201 });
  }),
  http.post(`${P}/support-grants/:gid/revoke`, ({ request, params }) => {
    const denied = operator(request);
    if (denied) return denied;
    const g = load().grants.find((x) => x.id === params.gid);
    if (!g) return notFound('Support grant');
    if (g.status !== 'approved' && g.status !== 'requested') return problem(409, 'INVALID_TRANSITION', 'Not possible now', 'This grant is already closed.');
    g.status = 'revoked';
    audit('support_access.revoked', find(g.tenantId) ?? null);
    save();
    return HttpResponse.json(g);
  }),
  http.get(`${P}/audit`, ({ request }) => {
    const denied = operator(request);
    if (denied) return denied;
    const q = new URL(request.url).searchParams;
    const tenantId = q.get('tenantId');
    const items = load().audit.filter((e) => !tenantId || e.resourceId === tenantId);
    return HttpResponse.json({ items, nextCursor: null });
  }),
];

export const phase7Handlers: HttpHandler[] = [...tenantHandlers, ...platformHandlers];
