import { Injectable } from '@nestjs/common';
import type { Tx } from '@dms/db';
import { tenantKeys, type BlobLocation, type TenantKeys } from '@dms/storage';
import { AppError } from '../platform/errors.js';

export type VolumeRole = 'primary' | 'staging' | 'derived' | 'quarantine' | 'archive';

export interface VolumeInfo {
  id: string;
  name: string;
  role: VolumeRole;
  bucket: string;
  /** Key prefix inside the bucket, or undefined. */
  prefix: string | undefined;
  status: string;
}

/**
 * Resolves storage volumes (D-14, D-36). `volume` is a platform table read through the `volume_info` view;
 * `tenant_volume` maps a role to a volume per tenant, falling back to the role's default volume.
 * Reads run in the caller's tenant transaction (the view is empty without a tenant).
 */
@Injectable()
export class VolumeRegistry {
  /** The volume new objects of `role` are written to for the transaction's tenant. */
  async forRole(trx: Tx, role: VolumeRole): Promise<VolumeInfo> {
    const mapped = await trx
      .selectFrom('tenant_volume as tv')
      .innerJoin('volume_info as v', 'v.id', 'tv.volume_id')
      .select(['v.id', 'v.name', 'v.role', 'v.bucket', 'v.prefix', 'v.status'])
      .where('tv.role', '=', role)
      .executeTakeFirst();
    const row =
      mapped ??
      (await trx
        .selectFrom('volume_info')
        .select(['id', 'name', 'role', 'bucket', 'prefix', 'status'])
        .where('role', '=', role)
        .where('is_default', '=', true)
        .executeTakeFirst());
    if (!row?.id) throw new AppError('SERVICE_UNAVAILABLE', `No storage volume for role ${role}`);
    return toInfo(row);
  }

  async byId(trx: Tx, id: string): Promise<VolumeInfo> {
    const row = await trx
      .selectFrom('volume_info')
      .select(['id', 'name', 'role', 'bucket', 'prefix', 'status'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row?.id)
      throw new AppError('SERVICE_UNAVAILABLE', `Storage volume ${id} is not available`);
    return toInfo(row);
  }

  /** Key builder of a tenant on a volume (`[<prefix>/]tenants/<tenantId>/...`). */
  keys(volume: VolumeInfo, tenantId: string): TenantKeys {
    return tenantKeys(tenantId, volume.prefix ? { volumePrefix: volume.prefix } : {});
  }

  /** Content-addressed location of a blob on a volume. */
  blobLocation(volume: VolumeInfo, tenantId: string, sha256: string): BlobLocation {
    return { bucket: volume.bucket, key: this.keys(volume, tenantId).blob(sha256) };
  }
}

function toInfo(r: {
  id: string | null;
  name: string | null;
  role: string | null;
  bucket: string | null;
  prefix: string | null;
  status: string | null;
}): VolumeInfo {
  return {
    id: r.id!,
    name: r.name!,
    role: r.role as VolumeRole,
    bucket: r.bucket!,
    prefix: r.prefix ? r.prefix : undefined,
    status: r.status!,
  };
}
