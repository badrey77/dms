/**
 * Phase 5 admin contracts (phase5-interfaces.md §6-§7): invite a user (T5.07) and the admin folder tree with
 * take-ownership (T5.08).
 */
import { z } from 'zod';
import { AclEntrySchema } from './acl.js';
import { RightsSchema } from './rights.js';
import { AdminUserSchema } from './admin.js';

// ---- invitations (T5.07) ----

export const InviteUserSchema = z
  .object({
    email: z.email().max(320),
    displayName: z.string().trim().min(1).max(200).optional(),
    roleIds: z.array(z.uuid()).max(50).optional(),
    groupIds: z.array(z.uuid()).max(100).optional(),
  })
  .meta({ id: 'InviteUser' });
export type InviteUser = z.infer<typeof InviteUserSchema>;

export const InvitationSchema = z
  .object({
    user: AdminUserSchema,
    /** The identity provider accepted the "set your password" email (Mailpit in dev). */
    emailSent: z.boolean(),
    /** When the email's link expires. */
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: 'Invitation' });
export type Invitation = z.infer<typeof InvitationSchema>;

// ---- admin folders (T5.08) ----

export const AdminFolderSchema = z
  .object({
    id: z.uuid(),
    parentId: z.uuid().nullable(),
    name: z.string(),
    /** Display path, e.g. `/Acme Corp/HR/Private`. */
    path: z.string(),
    depth: z.number().int(),
    aclId: z.uuid(),
    aclName: z.string().nullable(),
    /** True when the folder uses its parent's ACL. */
    inherited: z.boolean(),
    entries: z.array(AclEntrySchema),
    /** Whether the calling administrator can read the folder through the ACL (no break-glass). */
    adminCanRead: z.boolean(),
    /** The calling administrator's effective rights on the folder through the ACL; empty = no admin access. */
    callerRights: RightsSchema,
  })
  .meta({ id: 'AdminFolder' });
export type AdminFolder = z.infer<typeof AdminFolderSchema>;

export const AdminFolderTreeSchema = z
  .object({ items: z.array(AdminFolderSchema), truncated: z.boolean() })
  .meta({ id: 'AdminFolderTree' });
export type AdminFolderTree = z.infer<typeof AdminFolderTreeSchema>;

export const TakeOwnershipSchema = z.object({ reason: z.string().trim().min(3).max(500) }).meta({ id: 'TakeOwnership' });
export type TakeOwnership = z.infer<typeof TakeOwnershipSchema>;
