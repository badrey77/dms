/**
 * ACL evaluation (CONC §2.1, D-02). Effective rights = `OR(allow) & ~OR(deny)` over the entries of the
 * resource's effective ACL that match the caller's principal set, then status/lock/hold overlays.
 * v1 stores deny_mask = 0 (DB check), but evaluation already honours it, so enabling deny needs no code here.
 */
import { isInCapture, type DocumentStatus } from './lifecycle.js';
import { ALL_RIGHTS, Rights, normalizeMask } from './rights.js';

export type PrincipalType = 'user' | 'group' | 'role' | 'everyone';

export interface AclEntry {
  principalType: PrincipalType;
  /** null for `everyone`. */
  principalId: string | null;
  allowMask: number;
  denyMask: number;
}

/** P(u) = {user u} ∪ groups(u) ∪ roles(u) ∪ {everyone}. Phase 1: {user, everyone} (groups/roles empty). */
export interface PrincipalSet {
  userId: string;
  groupIds: readonly string[];
  roleIds: readonly string[];
}

export function principalSet(userId: string, groupIds: readonly string[] = [], roleIds: readonly string[] = []): PrincipalSet {
  return { userId, groupIds, roleIds };
}

export function entryMatches(entry: AclEntry, p: PrincipalSet): boolean {
  switch (entry.principalType) {
    case 'everyone':
      return true;
    case 'user':
      return entry.principalId === p.userId;
    case 'group':
      return entry.principalId !== null && p.groupIds.includes(entry.principalId);
    case 'role':
      return entry.principalId !== null && p.roleIds.includes(entry.principalId);
    default:
      return false;
  }
}

/** Base rights: `OR(allow) & ~OR(deny)` over matching entries. Deny wins. */
export function effectiveMask(entries: readonly AclEntry[], p: PrincipalSet): number {
  let allow = 0;
  let deny = 0;
  for (const e of entries) {
    if (!entryMatches(e, p)) continue;
    allow |= e.allowMask;
    deny |= e.denyMask;
  }
  return normalizeMask(allow & ~deny);
}

/** Folder overlays: none in v1 (folders have no status). Kept for symmetry. */
export function folderRights(base: number): number {
  return normalizeMask(base);
}

export interface DocumentOverlayContext {
  status: DocumentStatus;
  /** Uploader (`document.created_by`). */
  createdBy: string | null;
  legalHold: boolean;
  /** Holder of an unexpired lock, if any. */
  lockedBy: string | null;
  /** The caller. */
  userId: string;
  /**
   * The caller may see documents still in capture (review queue role or admin). Phase 1: false for everyone;
   * `capture.review` / admin roles arrive in Phase 2.
   */
  seesCapture?: boolean;
}

const RECORD_STRIP = Rights.EDIT_CONTENT | Rights.EDIT_META | Rights.DELETE;
const CONTENT_RIGHTS = Rights.READ_CONTENT | Rights.DOWNLOAD;

/**
 * Overlays applied after the ACL (CONC §2.1 step 3):
 * - in capture (`captured/processing/review`): visible only to the uploader and review/admin (else nothing);
 * - `retained` / `disposition_pending`: no EDIT_CONTENT, EDIT_META, DELETE;
 * - `disposed`: READ_META only;
 * - `trashed`: READ_META and DELETE (restore) only;
 * - `failed`: no content rights (there may be no readable content), no EDIT_CONTENT;
 * - legal hold: no DELETE;
 * - locked by someone else: no EDIT_CONTENT.
 */
export function applyDocumentOverlays(base: number, ctx: DocumentOverlayContext): number {
  let m = normalizeMask(base);
  if (isInCapture(ctx.status) && ctx.createdBy !== ctx.userId && !ctx.seesCapture) return 0;
  switch (ctx.status) {
    case 'retained':
    case 'disposition_pending':
      m &= ~RECORD_STRIP;
      break;
    case 'disposed':
      m &= Rights.READ_META;
      break;
    case 'trashed':
      m &= Rights.READ_META | Rights.DELETE;
      break;
    case 'failed':
      m &= ~(CONTENT_RIGHTS | Rights.EDIT_CONTENT);
      break;
    default:
      break;
  }
  if (ctx.legalHold) m &= ~Rights.DELETE;
  if (ctx.lockedBy !== null && ctx.lockedBy !== ctx.userId) m &= ~Rights.EDIT_CONTENT;
  return m;
}

/** Visibility decision for a single resource (CONC §4): no READ_META → 404, else missing rights → 403. */
export type AccessDecision = 'allow' | 'not_found' | 'forbidden';

export function decide(mask: number, required: number): AccessDecision {
  const r = normalizeMask(required) | Rights.READ_META;
  if ((mask & Rights.READ_META) === 0) return 'not_found';
  return (mask & r) === r ? 'allow' : 'forbidden';
}

export { ALL_RIGHTS };

/** Stable cache key of a principal set (D-28: `readable_acl_ids` cached per principal set). */
export function principalSetKey(p: PrincipalSet): string {
  return `${p.userId}|${[...p.groupIds].sort().join(',')}|${[...p.roleIds].sort().join(',')}`;
}

/**
 * Break-glass overlay (D-16): a holder of `acl.break_glass` with an unexpired, reasoned grant on the document gets
 * read access (READ_META, READ_CONTENT, DOWNLOAD) on top of the ACL. Applied before the status overlays.
 */
export const BREAK_GLASS_MASK = Rights.READ_META | Rights.READ_CONTENT | Rights.DOWNLOAD;

export function withBreakGlass(base: number, granted: boolean): number {
  return normalizeMask(granted ? base | BREAK_GLASS_MASK : base);
}

/**
 * Folder moves (T2.06): `path` is the ltree of ancestor ids including self. A folder cannot move into itself or
 * one of its descendants.
 */
export function isSameOrDescendantPath(candidate: string, ancestor: string): boolean {
  return candidate === ancestor || candidate.startsWith(`${ancestor}.`);
}

/** The new path of a node under a moved subtree: `oldRoot` is replaced by `newRoot`. */
export function repath(path: string, oldRoot: string, newRoot: string): string {
  if (!isSameOrDescendantPath(path, oldRoot)) throw new Error(`${path} is not under ${oldRoot}`);
  return newRoot + path.slice(oldRoot.length);
}
