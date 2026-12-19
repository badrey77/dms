import { Inject, Injectable } from '@nestjs/common';
import {
  INGEST_OPERATE_PERMISSIONS,
  newId,
  type CaptureSource,
  type CaptureSourceConfig,
  type CreateCaptureSource,
  type UpdateCaptureSource,
} from '@dms/contracts';
import type { Tx } from '@dms/db';
import type { JobQueue } from '@dms/queue';
import { RequestContext } from '../context/request-context.js';
import { PIPE_ACCESS_PORT, PIPE_AUDIT_PORT, type PipeAccessPort, type PipeAuditPort } from '../content/ports.js';
import { PIPE_JOB_QUEUE } from '../content/tokens.js';
import { TenantDb } from '../platform/database.js';
import { AppError } from '../platform/errors.js';
import { SecretRefs } from '../tenancy/secret-refs.js';
import { CAPTURE_POLL } from './queues.js';

type Row = {
  id: string;
  name: string;
  kind: string;
  config: unknown;
  secret_ref: string | null;
  target_folder_id: string;
  run_as_user_id: string;
  enabled: boolean;
  poll_seconds: number;
  last_poll_at: Date | null;
  last_status: string | null;
  last_error: string | null;
  counts: unknown;
  created_at: Date;
  updated_at: Date;
};

const toDto = (r: Row): CaptureSource => ({
  id: r.id,
  name: r.name,
  kind: r.kind as CaptureSource['kind'],
  config: r.config as CaptureSourceConfig,
  hasSecret: r.secret_ref !== null,
  targetFolderId: r.target_folder_id,
  runAsUserId: r.run_as_user_id,
  enabled: r.enabled,
  pollSeconds: r.poll_seconds,
  lastPollAt: r.last_poll_at?.toISOString() ?? null,
  lastStatus: r.last_status as CaptureSource['lastStatus'],
  lastError: r.last_error,
  counts: { ingested: 0, skipped: 0, failed: 0, ...(r.counts as object) },
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});

/**
 * `/capture-sources` (T10.21): watched folders, S3 inbox prefixes and mailboxes of the tenant. Needs `admin.pipeline` or
 * `ingest.admin`. Secrets are sealed with the platform secret key and never returned. Documents are created as the source's
 * run-as user, who needs CREATE on the target folder (checked when the source is saved and again at every poll).
 */
@Injectable()
export class CaptureSourcesService {
  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    @Inject(PIPE_ACCESS_PORT) private readonly access: PipeAccessPort,
    @Inject(PIPE_AUDIT_PORT) private readonly audit: PipeAuditPort,
    @Inject(PIPE_JOB_QUEUE) private readonly queue: JobQueue,
    private readonly secrets: SecretRefs,
  ) {}

  async list(): Promise<CaptureSource[]> {
    await this.assertAdmin();
    return this.db.read(async (trx) => (await trx.selectFrom('capture_source').selectAll().orderBy('name').execute()).map((r) => toDto(r as unknown as Row)));
  }

  async get(id: string): Promise<CaptureSource> {
    await this.assertAdmin();
    return this.db.read((trx) => this.load(trx, id));
  }

  async create(input: CreateCaptureSource): Promise<CaptureSource> {
    await this.assertAdmin();
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    this.checkSecret(input.config.kind, input.secret);
    const id = newId();
    return this.db.tx(async (trx) => {
      const runAs = input.runAsUserId ?? userId;
      await this.checkTarget(trx, runAs, input.targetFolderId);
      try {
        await trx
          .insertInto('capture_source')
          .values({
            tenant_id: tenantId,
            id,
            name: input.name,
            kind: input.config.kind,
            config: JSON.stringify(input.config),
            secret_ref: input.secret ? this.secrets.toRef(input.secret) : null,
            target_folder_id: input.targetFolderId,
            run_as_user_id: runAs,
            enabled: input.enabled,
            poll_seconds: input.pollSeconds,
            created_by: userId,
          })
          .execute();
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new AppError('NAME_CONFLICT', `A capture source named "${input.name}" already exists`);
        throw e;
      }
      await this.audit.record(trx, { action: 'capture_source.created', actorId: userId, resourceType: 'capture_source', resourceId: id, details: { name: input.name, kind: input.config.kind, targetFolderId: input.targetFolderId, runAsUserId: runAs } });
      return this.load(trx, id);
    });
  }

  async update(id: string, patch: UpdateCaptureSource): Promise<CaptureSource> {
    await this.assertAdmin();
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      const cur = await this.loadRow(trx, id);
      if (patch.config && patch.config.kind !== cur.kind) throw new AppError('VALIDATION_FAILED', `The kind of a source cannot change (${cur.kind})`);
      const set: Record<string, unknown> = {};
      const changed: string[] = [];
      const put = (col: string, v: unknown, label: string) => {
        set[col] = v;
        changed.push(label);
      };
      if (patch.name !== undefined) put('name', patch.name, 'name');
      if (patch.config) put('config', JSON.stringify(patch.config), 'config');
      if (patch.secret !== undefined) put('secret_ref', patch.secret === null ? null : this.secrets.toRef(patch.secret), 'secret');
      if (patch.enabled !== undefined) put('enabled', patch.enabled, 'enabled');
      if (patch.pollSeconds !== undefined) put('poll_seconds', patch.pollSeconds, 'pollSeconds');
      const folder = patch.targetFolderId ?? cur.target_folder_id;
      const runAs = patch.runAsUserId ?? cur.run_as_user_id;
      if (patch.targetFolderId !== undefined || patch.runAsUserId !== undefined) {
        await this.checkTarget(trx, runAs, folder);
        if (patch.targetFolderId !== undefined) put('target_folder_id', folder, 'targetFolderId');
        if (patch.runAsUserId !== undefined) put('run_as_user_id', runAs, 'runAsUserId');
      }
      if (changed.length === 0) return toDto(cur);
      const hasSecret = patch.secret === undefined ? cur.secret_ref !== null : patch.secret !== null;
      if ((cur.kind === 'imap' || cur.kind === 'graph') && !hasSecret) throw new AppError('VALIDATION_FAILED', `A ${cur.kind} source needs its secret`);
      try {
        await trx.updateTable('capture_source').set(set).where('id', '=', id).execute();
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new AppError('NAME_CONFLICT', `A capture source named "${patch.name}" already exists`);
        throw e;
      }
      await this.audit.record(trx, { action: 'capture_source.updated', actorId: userId, resourceType: 'capture_source', resourceId: id, details: { changed } });
      return this.load(trx, id);
    });
  }

  async remove(id: string): Promise<void> {
    await this.assertAdmin();
    const userId = this.ctx.requirePrincipal().userId;
    await this.db.tx(async (trx) => {
      const cur = await this.loadRow(trx, id);
      await trx.deleteFrom('capture_source').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'capture_source.deleted', actorId: userId, resourceType: 'capture_source', resourceId: id, details: { name: cur.name, kind: cur.kind } });
    });
  }

  /** `POST /capture-sources/{id}/poll`: asks the worker to look at this source now (even when disabled or not due). */
  async pollNow(id: string): Promise<CaptureSource> {
    await this.assertAdmin();
    const userId = this.ctx.requirePrincipal().userId;
    const tenantId = this.ctx.requireTenant().id;
    return this.db.tx(async (trx) => {
      await this.loadRow(trx, id);
      await this.queue.send(CAPTURE_POLL, { sourceId: id }, { tenantId, userId, tx: trx, singletonKey: `capture:${id}:now` });
      await this.audit.record(trx, { action: 'capture_source.polled', actorId: userId, resourceType: 'capture_source', resourceId: id, details: {} });
      return this.load(trx, id);
    });
  }

  private checkSecret(kind: string, secret: string | undefined): void {
    if ((kind === 'imap' || kind === 'graph') && !secret) throw new AppError('VALIDATION_FAILED', `A ${kind} source needs a secret (${kind === 'imap' ? 'the mailbox password' : 'the client secret'})`);
    if ((kind === 'directory' || kind === 's3_prefix') && secret) throw new AppError('VALIDATION_FAILED', `A ${kind} source has no secret`);
  }

  /** The run-as user must be an active user who can create documents in the target folder. */
  private async checkTarget(trx: Tx, userId: string, folderId: string): Promise<void> {
    const u = await trx.selectFrom('user').select('status').where('id', '=', userId).executeTakeFirst();
    if (!u || u.status !== 'active') throw new AppError('VALIDATION_FAILED', 'runAsUserId is not an active user of this workspace');
    const f = await trx.selectFrom('folder').select('id').where('id', '=', folderId).where('deleted_at', 'is', null).executeTakeFirst();
    if (!f) throw new AppError('VALIDATION_FAILED', 'targetFolderId is not a folder of this workspace');
    try {
      await this.access.assertCanCreateInFolder(trx, userId, folderId);
    } catch (e) {
      if (e instanceof AppError && (e.code === 'ACL_DENIED' || e.code === 'NOT_FOUND')) throw new AppError('VALIDATION_FAILED', 'The run-as user cannot create documents in the target folder');
      throw e;
    }
  }

  private async loadRow(trx: Tx, id: string): Promise<Row> {
    const r = await trx.selectFrom('capture_source').selectAll().where('id', '=', id).executeTakeFirst();
    if (!r) throw new AppError('NOT_FOUND', 'Capture source not found');
    return r as unknown as Row;
  }

  private async load(trx: Tx, id: string): Promise<CaptureSource> {
    return toDto(await this.loadRow(trx, id));
  }

  private async assertAdmin(): Promise<void> {
    const principal = this.ctx.requirePrincipal();
    for (const p of INGEST_OPERATE_PERMISSIONS) if (await this.access.hasPermission(principal, p)) return;
    throw new AppError('PERMISSION_REQUIRED', `Needs one of: ${INGEST_OPERATE_PERMISSIONS.join(', ')}`, { permission: [...INGEST_OPERATE_PERMISSIONS] });
  }
}
