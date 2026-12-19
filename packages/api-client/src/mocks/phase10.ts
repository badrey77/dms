import { http, HttpResponse, type HttpHandler } from 'msw';
import type { BatchRow, CaptureSource, CaptureSourceConfig, IngestBatch, MaintenanceRun } from '../generated/model';
import { problem, storage } from './common';
import { permissionsOf } from './identity';
import { ctx, type Ctx } from './phase1';
import type { MockBatch, MockWorld } from './world';

/**
 * Phase 10 mock endpoints (UI stream): bulk import (`POST /ingest/batches` with dry run, batch list, batch and its rows), capture sources
 * (CRUD, poll now) and the tenant maintenance runs. Contract: docs/planning/phase10-interfaces.md. A batch finishes by itself over
 * `dms.mock.batchMs` (default 4000); rows whose file name contains "corrupt" fail. The platform side (volume stats, maintenance) is in phase7.ts.
 */

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const batchMs = () => Number(storage().getItem('dms.mock.batchMs') ?? 4000) || 1;
const forbidden = () => problem(403, 'PERMISSION_REQUIRED', 'Permission required', 'This needs the admin.pipeline permission.', { permission: 'admin.pipeline' });
const notFound = (what: string) => problem(404, 'NOT_FOUND', `${what} not found`, `${what} does not exist or you cannot see it.`);
/** A file part (not `instanceof Blob`: the part may come from another realm's `File`, e.g. Node's in tests). */
const isFile = (v: unknown): v is Blob & { name?: string } => typeof v === 'object' && v !== null && typeof (v as Blob).text === 'function';
const KNOWN_TEMPLATES = ['invoice', 'contract', 'delivery-note', 'hr-letter'];

function pipelineAdmin(request: Request): Ctx | Response {
  const c = ctx(request);
  if (c instanceof Response) return c;
  return permissionsOf(c.world.dir, c.me).includes('admin.pipeline') ? c : forbidden();
}

/* ------------------------------------------------------------------ CSV */

/** Splits CSV text into records of `{line, cells}` (the physical line each record starts on); quotes may hold the delimiter and "" . */
export function parseCsv(text: string): { header: string[]; rows: Array<{ line: number; cells: string[] }> } {
  const src = text.replace(/^\uFEFF/, '');
  const first = src.split(/\r?\n/, 1)[0] ?? '';
  const delim = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ';' : ',';
  const records: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cur = '';
  let quoted = false;
  let line = 1;
  let startLine = 1;
  const endRecord = () => {
    cells.push(cur);
    if (cells.some((x) => x.trim() !== '')) records.push({ line: startLine, cells });
    cells = [];
    cur = '';
  };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else {
        if (ch === '\n') line++;
        cur += ch;
      }
    } else if (ch === '"') quoted = true;
    else if (ch === delim) {
      cells.push(cur);
      cur = '';
    } else if (ch === '\n') {
      endRecord();
      line++;
      startLine = line;
    } else if (ch !== '\r') cur += ch;
  }
  if (cur !== '' || cells.length) endRecord();
  const [head, ...rows] = records;
  return { header: (head?.cells ?? []).map((h) => h.trim().toLowerCase()), rows };
}

const ALIASES: Record<string, string> = { filepath: 'file', file_path: 'file', path: 'file', filename: 'file', folderpath: 'folder', folder_path: 'folder' };

function readManifest(world: MockWorld, text: string) {
  const { header, rows } = parseCsv(text);
  const cols = header.map((h) => ALIASES[h] ?? h);
  const folders = new Set([...world.folders.values()].map((f) => f.path));
  const templates = new Set([...KNOWN_TEMPLATES, ...[...(world.templates?.values() ?? [])].filter((t) => t.status === 'active').map((t) => t.key.toLowerCase())]);
  const errors: Array<{ line: number; field?: string; message: string; text: string }> = [];
  const parsed: MockBatch['rows'] = [];
  const err = (line: number, message: string, field?: string) => errors.push({ line, ...(field ? { field } : {}), message, text: `row ${line}: ${message}` });
  if (!cols.includes('file')) err(1, "the manifest has no 'file' column", 'file');
  for (const r of rows) {
    const get = (name: string) => (r.cells[cols.indexOf(name)] ?? '').trim();
    const file = get('file');
    const folder = get('folder') || '/';
    const template = get('template');
    if (!file) {
      err(r.line, 'file is empty', 'file');
      continue;
    }
    if (!folders.has(folder)) err(r.line, `unknown folder '${folder}'`, 'folder');
    if (template && !templates.has(template.toLowerCase())) err(r.line, `unknown template '${template}'`, 'template');
    const values: Record<string, string> = {};
    cols.forEach((c, i) => {
      if (c && !['file', 'folder', 'template'].includes(c) && (r.cells[i] ?? '').trim()) values[c] = r.cells[i]!.trim();
    });
    parsed.push({ lineNo: r.line, filePath: file, folderPath: folder, templateKey: template || null, values });
  }
  if (rows.length > 2000) err(1, 'a manifest holds at most 2000 rows');
  return { rows: parsed, errors };
}

/* ------------------------------------------------------------------ batches */

const batchesOf = (w: MockWorld) => (w.batches ??= new Map());

function progress(b: MockBatch) {
  const n = b.rows.length;
  const frac = Math.min(1, (Date.now() - b.createdMs) / batchMs());
  const done = Math.floor(n * frac);
  const failing = (r: MockBatch['rows'][number]) => /corrupt/i.test(r.filePath);
  const state = (r: MockBatch['rows'][number], i: number): BatchRow['state'] =>
    b.cancelled ? 'cancelled' : i < done ? (failing(r) ? 'failed' : 'completed') : frac < 1 && i < done + 4 ? 'running' : 'queued';
  return { frac, state, failing };
}

function wireBatch(b: MockBatch): IngestBatch {
  const { frac, state } = progress(b);
  const counts = { total: b.rows.length, queued: 0, running: 0, review: 0, completed: 0, failed: 0, cancelled: 0 };
  b.rows.forEach((r, i) => counts[state(r, i)]++);
  const status = frac < 1 && !b.cancelled ? 'running' : counts.failed ? 'failed' : counts.cancelled === counts.total ? 'cancelled' : 'completed';
  return { id: b.id, name: b.name, status, sourceKind: 'zip', counts, submittedBy: b.submittedBy, createdAt: iso(b.createdMs), updatedAt: iso(Math.min(Date.now(), b.createdMs + batchMs())) };
}

function wireRows(b: MockBatch): BatchRow[] {
  const { state, failing } = progress(b);
  return b.rows.map((r, i) => {
    const s = state(r, i);
    return {
      lineNo: r.lineNo,
      filePath: r.filePath,
      folderPath: r.folderPath,
      templateKey: r.templateKey,
      values: r.values,
      jobId: s === 'queued' ? null : `job-${b.id}-${r.lineNo}`,
      state: s,
      documentId: s === 'completed' ? `doc-${b.id}-${r.lineNo}` : null,
      error: s === 'failed' && failing(r) ? { code: 'CORRUPT_FILE', message: 'The file could not be read (corrupt PDF).', stage: 'normalize' } : null,
    } as BatchRow;
  });
}

const visible = (c: Ctx, b: MockBatch | undefined, all = false) => (b && (all || b.submittedBy === c.user.id || permissionsOf(c.world.dir, c.me).includes('admin.pipeline')) ? b : undefined);

const batchHandlers: HttpHandler[] = [
  http.post('*/api/v1/ingest/batches', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const form = await request.formData();
    const manifest = form.get('manifest');
    if (!isFile(manifest)) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'The manifest file is required.', { errors: [{ path: 'manifest', message: 'Required', code: 'required' }] });
    const archive = form.get('archive');
    if (!isFile(archive) && !form.get('s3Prefix')) return problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Give a ZIP archive or an s3Prefix.', { errors: [{ path: 'archive', message: 'Required', code: 'required' }] });
    const dryRun = form.get('dryRun') === 'true';
    const { rows, errors } = readManifest(c.world, await manifest.text());
    const rowCount = rows.length;
    if (dryRun) return HttpResponse.json({ dryRun: true, ok: errors.length === 0, rowCount, errors, batch: null });
    const key = request.headers.get('Idempotency-Key');
    if (!key) return problem(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key required', 'Send an Idempotency-Key header.');
    const seen = c.world.idempotency.get(`batch:${key}`) as MockBatch | undefined;
    if (seen) return HttpResponse.json({ dryRun: false, ok: true, rowCount: seen.rows.length, errors: [], batch: wireBatch(seen) }, { status: 202, headers: { Location: `/api/v1/ingest/batches/${seen.id}` } });
    if (errors.length)
      return problem(400, 'VALIDATION_FAILED', 'The request is invalid', `${errors.length} row(s) are invalid; nothing was created.`, {
        errors: errors.map((e) => ({ path: `row ${e.line}`, message: e.message, code: 'invalid_row' })),
      });
    const id = `0190f2a0-0000-7000-8000-${(0x9100000000 + ++c.world.seq).toString(16).padStart(12, '0')}`;
    const name = String(form.get('name') ?? '').trim() || (isFile(archive) ? (archive.name ?? null) : null);
    const batch: MockBatch = { id, name, rows, createdMs: Date.now(), submittedBy: c.user.id, cancelled: false };
    batchesOf(c.world).set(id, batch);
    c.world.idempotency.set(`batch:${key}`, batch);
    return HttpResponse.json({ dryRun: false, ok: true, rowCount, errors: [], batch: wireBatch(batch) }, { status: 202, headers: { Location: `/api/v1/ingest/batches/${id}` } });
  }),
  http.get('*/api/v1/ingest/batches', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const all = new URL(request.url).searchParams.get('submittedBy') === 'all';
    if (all && !permissionsOf(c.world.dir, c.me).includes('admin.pipeline')) return forbidden();
    const items = [...batchesOf(c.world).values()]
      .filter((b) => all || b.submittedBy === c.user.id)
      .sort((a, b) => b.createdMs - a.createdMs)
      .map(wireBatch);
    return HttpResponse.json({ items, nextCursor: null });
  }),
  http.get('*/api/v1/ingest/batches/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const b = visible(c, batchesOf(c.world).get(String(params.id)));
    return b ? HttpResponse.json(wireBatch(b)) : notFound('Batch');
  }),
  http.get('*/api/v1/ingest/batches/:id/rows', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const b = visible(c, batchesOf(c.world).get(String(params.id)));
    if (!b) return notFound('Batch');
    const q = new URL(request.url).searchParams;
    const state = q.get('state');
    const limit = Number(q.get('limit') ?? 100) || 100;
    const from = Number(q.get('cursor') ?? 0) || 0;
    const rows = wireRows(b).filter((r) => !state || r.state === state);
    const page = rows.slice(from, from + limit);
    return HttpResponse.json({ items: page, nextCursor: from + limit < rows.length ? String(from + limit) : null });
  }),
];

/* ------------------------------------------------------------------ capture sources */

const sourcesOf = (c: Ctx): Map<string, CaptureSource> => {
  const w = c.world;
  if (!w.captureSources) {
    w.captureSources = new Map();
    const at = (n: number) => iso(Date.now() - n * 1000);
    const base = { targetFolderId: c.tenant.rootId, runAsUserId: c.user.id, enabled: true, createdAt: at(86_400), updatedAt: at(60) };
    const scanner: CaptureSource = { ...base, id: 'cs-scanner-1', name: 'Scanner 1', kind: 'directory', config: { kind: 'directory', path: 'scanner1' }, hasSecret: false, pollSeconds: 10, lastPollAt: at(4), lastStatus: 'ok', lastError: null, counts: { ingested: 3, skipped: 0, failed: 0 } };
    const mailbox: CaptureSource = { ...base, id: 'cs-mailbox', name: 'Demo mailbox', kind: 'imap', config: { kind: 'imap', host: 'greenmail', port: 3143, secure: false, username: 'demo', mailbox: 'INBOX' }, hasSecret: true, pollSeconds: 30, lastPollAt: at(12), lastStatus: 'ok', lastError: null, counts: { ingested: 3, skipped: 1, failed: 0 } };
    for (const s of [scanner, mailbox]) w.captureSources.set(s.id, s);
  }
  return w.captureSources;
};

function checkSource(body: { name?: string; config?: CaptureSourceConfig; secret?: string | null; targetFolderId?: string; pollSeconds?: number }, c: Ctx, existing?: CaptureSource) {
  const errors: Array<{ path: string; message: string; code: string }> = [];
  const bad = (path: string, message: string) => errors.push({ path, message, code: 'invalid' });
  const cfg = body.config;
  if (body.name !== undefined && !body.name.trim()) bad('name', 'Name is required');
  if (cfg?.kind === 'directory' && (!cfg.path || cfg.path.split(/[\\/]/).includes('..'))) bad('config.path', 'A relative path without ".." is required');
  if (cfg?.kind === 's3_prefix' && !cfg.prefix) bad('config.prefix', 'A prefix is required');
  if (cfg?.kind === 'imap' && (!cfg.host || !cfg.username)) bad(!cfg.host ? 'config.host' : 'config.username', 'Required');
  if (cfg?.kind === 'graph' && (!cfg.azureTenantId || !cfg.clientId || !cfg.mailbox)) bad('config.mailbox', 'Azure tenant, client and mailbox are required');
  if (!existing && (cfg?.kind === 'imap' || cfg?.kind === 'graph') && !body.secret) bad('secret', 'A secret is required for this kind of source');
  if (body.targetFolderId !== undefined && !c.world.folders.has(body.targetFolderId)) bad('targetFolderId', 'Unknown folder');
  if (body.pollSeconds !== undefined && (body.pollSeconds < 5 || body.pollSeconds > 86_400)) bad('pollSeconds', 'Between 5 and 86400 seconds');
  return errors.length ? problem(400, 'VALIDATION_FAILED', 'The request is invalid', 'Some fields are invalid.', { errors }) : null;
}

const sourceHandlers: HttpHandler[] = [
  http.get('*/api/v1/capture-sources', ({ request }) => {
    const c = pipelineAdmin(request);
    return c instanceof Response ? c : HttpResponse.json({ items: [...sourcesOf(c).values()].sort((a, b) => a.name.localeCompare(b.name)) });
  }),
  http.post('*/api/v1/capture-sources', async ({ request }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    const body = (await request.json()) as Partial<CaptureSource> & { secret?: string };
    const invalid = checkSource({ ...body, config: body.config }, c);
    if (invalid) return invalid;
    const map = sourcesOf(c);
    if ([...map.values()].some((s) => s.name.toLowerCase() === String(body.name).toLowerCase())) return problem(409, 'CONFLICT', 'Name already used', 'A capture source with this name exists.');
    const now = iso();
    const s: CaptureSource = {
      id: `cs-${++c.world.seq}`, name: String(body.name), kind: body.config!.kind, config: body.config!, hasSecret: !!body.secret, targetFolderId: body.targetFolderId!, runAsUserId: body.runAsUserId ?? c.user.id,
      enabled: body.enabled ?? true, pollSeconds: body.pollSeconds ?? 10, lastPollAt: null, lastStatus: null, lastError: null, counts: { ingested: 0, skipped: 0, failed: 0 }, createdAt: now, updatedAt: now,
    };
    map.set(s.id, s);
    return HttpResponse.json(s, { status: 201 });
  }),
  http.get('*/api/v1/capture-sources/:id', ({ request, params }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    const s = sourcesOf(c).get(String(params.id));
    return s ? HttpResponse.json(s) : notFound('Capture source');
  }),
  http.patch('*/api/v1/capture-sources/:id', async ({ request, params }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    const map = sourcesOf(c);
    const s = map.get(String(params.id));
    if (!s) return notFound('Capture source');
    const body = (await request.json()) as Partial<CaptureSource> & { secret?: string | null };
    const invalid = checkSource(body, c, s);
    if (invalid) return invalid;
    if (body.name !== undefined && [...map.values()].some((o) => o.id !== s.id && o.name.toLowerCase() === body.name!.toLowerCase())) return problem(409, 'CONFLICT', 'Name already used', 'A capture source with this name exists.');
    if (body.name !== undefined) s.name = body.name;
    if (body.config !== undefined) s.config = body.config;
    if (body.enabled !== undefined) s.enabled = body.enabled;
    if (body.pollSeconds !== undefined) s.pollSeconds = body.pollSeconds;
    if (body.targetFolderId !== undefined) s.targetFolderId = body.targetFolderId;
    if (body.runAsUserId !== undefined) s.runAsUserId = body.runAsUserId;
    if ('secret' in body) s.hasSecret = typeof body.secret === 'string' && body.secret !== '';
    s.updatedAt = iso();
    return HttpResponse.json(s);
  }),
  http.delete('*/api/v1/capture-sources/:id', ({ request, params }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    return sourcesOf(c).delete(String(params.id)) ? new HttpResponse(null, { status: 204 }) : notFound('Capture source');
  }),
  http.post('*/api/v1/capture-sources/:id/poll', ({ request, params }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    const s = sourcesOf(c).get(String(params.id));
    if (!s) return notFound('Capture source');
    const broken = s.config.kind === 'imap' && /invalid|down/i.test(s.config.host);
    s.lastPollAt = iso();
    s.lastStatus = broken ? 'error' : 'ok';
    s.lastError = broken ? `connect ECONNREFUSED ${(s.config as { host: string }).host}:993` : null;
    if (broken) s.counts.failed++;
    return HttpResponse.json({ queued: true }, { status: 202 });
  }),
];

/* ------------------------------------------------------------------ tenant maintenance */

const runsOf = (w: MockWorld): MaintenanceRun[] => {
  if (!w.maintenance) {
    const run = (id: string, kind: 'gc' | 'scrub', hours: number, stats: Record<string, unknown>): MaintenanceRun => ({ id, kind, status: 'ok', stats, error: null, startedAt: iso(Date.now() - hours * 3_600_000), finishedAt: iso(Date.now() - hours * 3_600_000 + 40_000) });
    w.maintenance = [run('mr-gc-1', 'gc', 7, { candidates: 12, deleted: 12, bytes: 4_200_000, graceHours: 24 }), run('mr-scrub-1', 'scrub', 30, { checked: 50, mismatches: [], missing: [] })];
  }
  return w.maintenance;
};

const maintenanceHandlers: HttpHandler[] = [
  http.get('*/api/v1/admin/maintenance', ({ request }) => {
    const c = pipelineAdmin(request);
    return c instanceof Response ? c : HttpResponse.json({ items: runsOf(c.world) });
  }),
  http.post('*/api/v1/admin/maintenance/:kind/run', ({ request, params }) => {
    const c = pipelineAdmin(request);
    if (c instanceof Response) return c;
    const kind = String(params.kind);
    if (kind !== 'gc' && kind !== 'scrub') return notFound('Maintenance kind');
    const runs = runsOf(c.world);
    const r: MaintenanceRun = { id: `mr-${++c.world.seq}`, kind, status: 'ok', stats: kind === 'gc' ? { candidates: 0, deleted: 0, bytes: 0, graceHours: 24 } : { checked: 50, mismatches: [], missing: [] }, error: null, startedAt: iso(), finishedAt: iso() };
    runs.unshift(r);
    return HttpResponse.json(r, { status: 202 });
  }),
];

export const phase10Handlers: HttpHandler[] = [...batchHandlers, ...sourceHandlers, ...maintenanceHandlers];
