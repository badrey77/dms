/**
 * IAM events (CORE, Phase 2; MASTER_PLAN §3.4, D-28). Consumers: ACL cache invalidation (NOTIFY acl_cache, in
 * process today) and search (acl.reassigned re-projects acl_id, Phase 5).
 */
import { z } from 'zod';
import { defineEvent } from './define.js';

/** The entries of an ACL changed (every resource pointing at it sees the change; no reindex). */
export const AclChanged = defineEvent({
  type: 'acl.changed',
  version: 1,
  aggregateType: 'acl',
  payload: z.object({ aclId: z.uuid(), rowVersion: z.number().int() }),
});

/** Resources now point at another ACL (break or restore inheritance, named ACL, move). */
export const AclReassigned = defineEvent({
  type: 'acl.reassigned',
  version: 1,
  aggregateType: 'acl',
  payload: z.object({
    /** The resource whose ACL was changed (the subtree root for folders). */
    resourceType: z.enum(['folder', 'document']),
    resourceId: z.uuid(),
    fromAclId: z.uuid(),
    toAclId: z.uuid(),
    reason: z.enum(['break_inheritance', 'restore_inheritance', 'named_acl', 'move']),
    /** Rows re-pointed (folders + documents), the resource included. */
    folders: z.number().int(),
    documents: z.number().int(),
  }),
});

/** A user's groups or roles changed (claim sync at login/refresh, or the admin API). */
export const MembershipChanged = defineEvent({
  type: 'membership.changed',
  version: 1,
  aggregateType: 'user',
  payload: z.object({
    userId: z.uuid(),
    source: z.enum(['idp_claims', 'admin']),
    addedGroupIds: z.array(z.uuid()),
    removedGroupIds: z.array(z.uuid()),
    addedRoleIds: z.array(z.uuid()),
    removedRoleIds: z.array(z.uuid()),
  }),
});

export const UserStatusChanged = defineEvent({
  type: 'user.status_changed',
  version: 1,
  aggregateType: 'user',
  payload: z.object({ userId: z.uuid(), status: z.enum(['active', 'disabled']) }),
});

export const IAM_EVENTS = [AclChanged, AclReassigned, MembershipChanged, UserStatusChanged] as const;
