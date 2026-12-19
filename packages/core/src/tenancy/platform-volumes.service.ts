import { Injectable } from '@nestjs/common';
import type { CreatePlatformVolume, MaintenanceRun, PlatformVolume, VolumeStatsList } from '@dms/contracts';
import { newId } from '@dms/contracts';
import { sql } from '@dms/db';
import { AppError } from '../platform/errors.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.js';

type VolumeRow = { id: string; name: string; role: string; bucket: string; prefix: string; is_default: boolean; status: string; capacity_bytes?: string | number | null; created_at: Date };
type TenantRole = 'primary' | 'derived' | 'quarantine' | 'archive';

const toVolume = (r: VolumeRow, tenantCount = 0): PlatformVolume => ({
  id: r.id,
  name: r.name,
  role: r.role as PlatformVolume['role'],
  bucket: r.bucket,
  prefix: r.prefix,
  isDefault: r.is_default,
  status: r.status as PlatformVolume['status'],
  capacityBytes: r.capacity_bytes == null ? null : Number(r.capacity_bytes),
  tenantCount,
  createdAt: r.created_at.toISOString(),
});

/**
 * Storage volumes in the platform console (T7.22, D-36): `volume` (platform table) and `tenant_volume` (the per-tenant
 * role -> volume mapping, read by the tenants through `VolumeRegistry`). Only new writes follow a mapping change: objects
 * already stored keep the volume recorded on their `file_blob` row. Every mutation writes `platform_audit_event`.
 */
@Injectable()
export class PlatformVolumesService {
  constructor(
    private readonly platform: PlatformDbService,
    private readonly audit: PlatformAuditService,
  ) {}

  async list(): Promise<PlatformVolume[]> {
    return this.platform.platformTx(async (trx) => {
      const rows = await trx.selectFrom('volume').selectAll().orderBy('role').orderBy('name').execute();
      const counts = await trx.selectFrom('tenant_volume').select(['volume_id', sql<string>`count(*)::text`.as('n')]).groupBy('volume_id').execute();
      const byVolume = new Map(counts.map((c) => [c.volume_id, Number(c.n)]));
      return rows.map((r) => toVolume(r as unknown as VolumeRow, byVolume.get(r.id) ?? 0));
    });
  }

  async create(input: CreatePlatformVolume): Promise<PlatformVolume> {
    const id = newId();
    try {
      await this.platform.platformTx(async (trx) => {
        if (input.isDefault) await trx.updateTable('volume').set({ is_default: false }).where('role', '=', input.role).where('is_default', '=', true).execute();
        await trx.insertInto('volume').values({ id, name: input.name, role: input.role, bucket: input.bucket, prefix: input.prefix, is_default: input.isDefault }).execute();
        await this.audit.record(trx, { action: 'volume.created', targetType: 'volume', targetId: id, details: { name: input.name, role: input.role, bucket: input.bucket, prefix: input.prefix, isDefault: input.isDefault } });
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new AppError('CONFLICT', `A volume named "${input.name}" already exists`);
      throw e;
    }
    return this.get(id);
  }

  async get(id: string): Promise<PlatformVolume> {
    const v = (await this.list()).find((x) => x.id === id);
    if (!v) throw new AppError('NOT_FOUND', 'Volume not found');
    return v;
  }

  async setStatus(id: string, status: PlatformVolume['status']): Promise<PlatformVolume> {
    await this.platform.platformTx(async (trx) => {
      const cur = await trx.selectFrom('volume').select(['status', 'is_default']).where('id', '=', id).executeTakeFirst();
      if (!cur) throw new AppError('NOT_FOUND', 'Volume not found');
      if (cur.is_default && status !== 'active') throw new AppError('INVALID_TRANSITION', 'A default volume must stay active: set another default first');
      await trx.updateTable('volume').set({ status }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'volume.status_changed', targetType: 'volume', targetId: id, details: { from: cur.status, to: status } });
    });
    return this.get(id);
  }

  /** Status and/or capacity of a volume (T10.24). The status rules of `setStatus` apply. */
  async update(id: string, patch: { status?: PlatformVolume['status'] | undefined; capacityBytes?: number | null | undefined }): Promise<PlatformVolume> {
    if (patch.status !== undefined) await this.setStatus(id, patch.status);
    if (patch.capacityBytes !== undefined) {
      await this.platform.platformTx(async (trx) => {
        const cur = await trx.selectFrom('volume').select('capacity_bytes').where('id', '=', id).executeTakeFirst();
        if (!cur) throw new AppError('NOT_FOUND', 'Volume not found');
        await trx.updateTable('volume').set({ capacity_bytes: patch.capacityBytes === null ? null : String(patch.capacityBytes) }).where('id', '=', id).execute();
        await this.audit.record(trx, { action: 'volume.capacity_changed', targetType: 'volume', targetId: id, details: { from: cur.capacity_bytes == null ? null : Number(cur.capacity_bytes), to: patch.capacityBytes } });
      });
    }
    return this.get(id);
  }

  /**
   * `GET /platform/v1/volumes/stats` (T10.24): bytes and objects (file_blob rows) per volume and, inside each, per tenant.
   * The platform role bypasses RLS, so one aggregate sees every tenant; no tenant row is returned, only sums.
   */
  async stats(): Promise<VolumeStatsList> {
    return this.platform.platformTx(async (trx) => {
      const [volumes, usage] = await Promise.all([
        trx.selectFrom('volume').selectAll().orderBy('role').orderBy('name').execute(),
        sql<{ volume_id: string; tenant_id: string; slug: string; bytes: string; n: string }>`
          select b.volume_id, b.tenant_id, t.slug, coalesce(sum(b.size_bytes), 0)::text as bytes, count(*)::text as n
            from file_blob b join tenant t on t.id = b.tenant_id
           group by b.volume_id, b.tenant_id, t.slug`.execute(trx),
      ]);
      const byVolume = new Map<string, typeof usage.rows>();
      for (const r of usage.rows) byVolume.set(r.volume_id, [...(byVolume.get(r.volume_id) ?? []), r]);
      let totalBytes = 0;
      let totalObjects = 0;
      const items = volumes.map((v) => {
        const tenants = (byVolume.get(v.id) ?? [])
          .map((r) => ({ tenantId: r.tenant_id, slug: r.slug, usedBytes: Number(r.bytes), objectCount: Number(r.n) }))
          .sort((a, b) => b.usedBytes - a.usedBytes || a.slug.localeCompare(b.slug));
        const usedBytes = tenants.reduce((a, t) => a + t.usedBytes, 0);
        const objectCount = tenants.reduce((a, t) => a + t.objectCount, 0);
        totalBytes += usedBytes;
        totalObjects += objectCount;
        const capacity = v.capacity_bytes == null ? null : Number(v.capacity_bytes);
        return {
          volumeId: v.id,
          name: v.name,
          role: v.role as PlatformVolume['role'],
          bucket: v.bucket,
          status: v.status as PlatformVolume['status'],
          isDefault: v.is_default,
          capacityBytes: capacity,
          usedBytes,
          objectCount,
          fillRatio: capacity ? Math.round((usedBytes / capacity) * 10000) / 10000 : null,
          tenants,
        };
      });
      return { items, totals: { usedBytes: totalBytes, objectCount: totalObjects }, generatedAt: new Date().toISOString() };
    });
  }

  /** `GET /platform/v1/maintenance`: the latest GC and scrub run of every tenant. */
  async maintenance() {
    return this.platform.platformTx(async (trx) => {
      const tenants = await trx.selectFrom('tenant').select(['id', 'slug']).orderBy('slug').execute();
      const runs = await sql<{ tenant_id: string; id: string; kind: string; status: string; stats: Record<string, unknown>; error: string | null; started_at: Date; finished_at: Date | null }>`
        select distinct on (tenant_id, kind) tenant_id, id, kind, status, stats, error, started_at, finished_at
          from maintenance_run order by tenant_id, kind, started_at desc`.execute(trx);
      const toRun = (r: (typeof runs.rows)[number] | undefined): MaintenanceRun | null =>
        r ? { id: r.id, kind: r.kind as MaintenanceRun['kind'], status: r.status as MaintenanceRun['status'], stats: r.stats ?? {}, error: r.error, startedAt: r.started_at.toISOString(), finishedAt: r.finished_at?.toISOString() ?? null } : null;
      return {
        items: tenants.map((t) => ({
          tenantId: t.id,
          slug: t.slug,
          gc: toRun(runs.rows.find((r) => r.tenant_id === t.id && r.kind === 'gc')),
          scrub: toRun(runs.rows.find((r) => r.tenant_id === t.id && r.kind === 'scrub')),
        })),
      };
    });
  }

  async tenantVolumes(tenantId: string) {
    return this.platform.platformTx(async (trx) => {
      await this.requireTenant(trx, tenantId);
      const rows = await trx
        .selectFrom('tenant_volume as tv')
        .innerJoin('volume as v', 'v.id', 'tv.volume_id')
        .select(['tv.role as mapped_role', 'tv.created_at as assigned_at', 'v.id', 'v.name', 'v.role', 'v.bucket', 'v.prefix', 'v.is_default', 'v.status', 'v.created_at'])
        .where('tv.tenant_id', '=', tenantId)
        .orderBy('tv.role')
        .execute();
      return rows.map((r) => ({ role: r.mapped_role as TenantRole, volume: (({ tenantCount: _t, ...v }) => v)(toVolume(r as unknown as VolumeRow)), assignedAt: r.assigned_at.toISOString() }));
    });
  }

  /** Map `role` of the tenant to `volumeId` (replaces the previous mapping). The volume must have that role and be active. */
  async assign(tenantId: string, role: TenantRole, volumeId: string) {
    await this.platform.platformTx(async (trx) => {
      await this.requireTenant(trx, tenantId);
      const v = await trx.selectFrom('volume').select(['role', 'status', 'name']).where('id', '=', volumeId).executeTakeFirst();
      if (!v) throw new AppError('NOT_FOUND', 'Volume not found');
      if (v.role !== role) throw new AppError('VALIDATION_FAILED', `Volume "${v.name}" has role ${v.role}, not ${role}`);
      if (v.status !== 'active') throw new AppError('INVALID_TRANSITION', `Volume "${v.name}" is ${v.status}: only an active volume can receive tenants`);
      const prev = await trx.selectFrom('tenant_volume').select('volume_id').where('tenant_id', '=', tenantId).where('role', '=', role).executeTakeFirst();
      if (prev) await trx.updateTable('tenant_volume').set({ volume_id: volumeId }).where('tenant_id', '=', tenantId).where('role', '=', role).execute();
      else await trx.insertInto('tenant_volume').values({ tenant_id: tenantId, id: newId(), role, volume_id: volumeId }).execute();
      await this.audit.record(trx, { action: 'tenant.volume_assigned', tenantId, targetType: 'volume', targetId: volumeId, details: { role, previousVolumeId: prev?.volume_id ?? null } });
    });
    return this.tenantVolumes(tenantId);
  }

  /** Back to the role's default volume. */
  async unassign(tenantId: string, role: TenantRole) {
    await this.platform.platformTx(async (trx) => {
      await this.requireTenant(trx, tenantId);
      const prev = await trx.deleteFrom('tenant_volume').where('tenant_id', '=', tenantId).where('role', '=', role).returning('volume_id').executeTakeFirst();
      if (!prev) throw new AppError('NOT_FOUND', `No ${role} volume is assigned to this tenant`);
      await this.audit.record(trx, { action: 'tenant.volume_unassigned', tenantId, targetType: 'volume', targetId: prev.volume_id, details: { role } });
    });
    return this.tenantVolumes(tenantId);
  }

  private async requireTenant(trx: Parameters<Parameters<PlatformDbService['platformTx']>[0]>[0], id: string): Promise<void> {
    const t = await trx.selectFrom('tenant').select('id').where('id', '=', id).executeTakeFirst();
    if (!t) throw new AppError('NOT_FOUND', 'Tenant not found');
  }
}
