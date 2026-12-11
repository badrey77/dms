import type { Tx } from '@dms/db';

/**
 * Derived content of a version copied to another version of the same blob (T3.01 restore as new). PIPE owns
 * `page` and `rendition`, so CORE calls this port inside the restore transaction; `PipeModule` binds
 * `VersionContentCopier`. Unbound: the new version has no page rows until PIPE renders them.
 */
export interface VersionContentPort {
  copyDerived(trx: Tx, input: { fromVersionId: string; toVersionId: string }): Promise<{ pages: number; renditions: number }>;
}

export const VERSION_CONTENT_PORT = Symbol('VersionContentPort');
