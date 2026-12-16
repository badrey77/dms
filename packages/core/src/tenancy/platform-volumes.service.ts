import { Injectable } from '@nestjs/common';
import type { CreatePlatformVolume, PlatformVolume } from '@dms/contracts';
import { newId } from '@dms/contracts';
import { sql } from '@dms/db';
import { AppError } from '../platform/errors.js';
import { PlatformAuditService } from './platform-audit.service.js';
import { PlatformDbService } from './platform-db.js';

type VolumeRow = { id: string; name: string; role: string; bucket: string; prefix: string; is_default: boolean; status: string; created_at: Date };
type TenantRole = 'primary' | 'derived' | 'quarantine' | 'archive';

const toVolume = (r: VolumeRow, tenantCount = 0): PlatformVolume => ({
  id: r.id,
  name: r.name,
  role: r.role as PlatformVolume['role'],
  bucket: r.bucket,
  prefix: r.prefix,
  isDefault: r.is_default,
  status: r.status as PlatformVolume['status'],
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
