import { Injectable } from '@nestjs/common';
import { decide, folderRights } from '@dms/domain/acl';
import type { Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AuthorizationService } from '../iam/authorization.service.js';
import { AppError } from '../platform/errors.js';

export interface FolderRow {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  acl_id: string;
  acl_inherited: boolean;
  row_version: number;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  ocr_language: string | null;
}

/** Every column of {@link FolderRow}, for selects and `returning`. */
export const FOLDER_COLUMNS = ['id', 'parent_id', 'name', 'path', 'acl_id', 'acl_inherited', 'row_version', 'created_at', 'updated_at', 'deleted_at', 'ocr_language'] as const;

export interface LoadedFolder {
  folder: FolderRow;
  /** Effective rights mask of the caller. */
  mask: number;
}

export interface FolderLoadOptions {
  forUpdate?: boolean;
  /** Also find a folder in the trash (restore). Default: live folders only. */
  includeDeleted?: boolean;
}

/**
 * The only loader for a single folder (T1.02, v1 principal set T2.03). 404 when the caller lacks READ_META (no
 * existence leak), 403 `ACL_DENIED` when another required right is missing; both denials are audited in their own
 * transaction.
 */
@Injectable()
export class FolderAccess {
  constructor(
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  async load(trx: Tx, folderId: string, required: number, opts: FolderLoadOptions = {}): Promise<LoadedFolder> {
    const principal = this.ctx.requirePrincipal();
    let q = trx.selectFrom('folder').select(FOLDER_COLUMNS).where('id', '=', folderId);
    if (!opts.includeDeleted) q = q.where('deleted_at', 'is', null);
    if (opts.forUpdate) q = q.forUpdate();
    const folder = await q.executeTakeFirst();
    if (!folder) throw new AppError('NOT_FOUND', 'Folder not found');
    const mask = folderRights(await this.authz.maskForAcl(trx, folder.acl_id, this.authz.principalSetOf(principal)));
    const decision = decide(mask, required);
    if (decision !== 'allow') {
      await this.audit.recordDenied({ action: 'folder.access_denied', resourceType: 'folder', resourceId: folderId, details: { required, held: mask } });
      if (decision === 'not_found') throw new AppError('NOT_FOUND', 'Folder not found');
      throw new AppError('ACL_DENIED', 'You do not have the rights needed on this folder');
    }
    return { folder, mask };
  }

  /** Rights of the caller on several folders at once (ancestors, children). */
  async masks(trx: Tx, aclIds: readonly string[]): Promise<Map<string, number>> {
    const principal = this.ctx.requirePrincipal();
    return this.authz.masksForAcls(trx, aclIds, this.authz.principalSetOf(principal));
  }
}
