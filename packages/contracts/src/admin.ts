/**
 * Identity administration (T2.05). Users are provisioned just-in-time at login; admins list them, deactivate
 * and reactivate them, and assign roles (`admin.users`). Groups: `idp` groups mirror the `groups` claim and are
 * read-only here; `local` groups are managed through the API (`admin.users`). Roles: CRUD (`admin.roles`);
 * the 4 system roles cannot be deleted and their permissions are fixed.
 */
import { z } from 'zod';
import { PageQuerySchema, cursorPage } from './pagination.js';

const dateTime = () => z.iso.datetime({ offset: true });

export const GroupRefSchema = z
  .object({ id: z.uuid(), name: z.string(), source: z.enum(['local', 'idp', 'scim']) })
  .meta({ id: 'GroupRef' });
export const RoleRefSchema = z.object({ id: z.uuid(), key: z.string(), name: z.string() }).meta({ id: 'RoleRef' });

export const UserStatusSchema = z.enum(['active', 'disabled']);

export const AdminUserSchema = z
  .object({
    id: z.uuid(),
    displayName: z.string(),
    email: z.string().nullable(),
    status: UserStatusSchema,
    lastLoginAt: dateTime().nullable(),
    createdAt: dateTime(),
    deactivatedAt: dateTime().nullable(),
    groups: z.array(GroupRefSchema),
    roles: z.array(RoleRefSchema),
    /** Effective permissions (union of the roles'). */
    permissions: z.array(z.string()),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'AdminUser' });
export type AdminUser = z.infer<typeof AdminUserSchema>;

export const AdminUserPageSchema = cursorPage(AdminUserSchema).meta({ id: 'AdminUserPage' });
export const UserListQuerySchema = PageQuerySchema.extend({
  q: z.string().trim().max(200).optional(),
  status: UserStatusSchema.optional(),
  roleId: z.uuid().optional(),
  groupId: z.uuid().optional(),
});

/** `PATCH /users/{id}` (If-Match optional): deactivate or reactivate. You cannot deactivate yourself (409). */
export const UpdateUserSchema = z.object({ status: UserStatusSchema }).meta({ id: 'UpdateUser' });
export type UpdateUser = z.infer<typeof UpdateUserSchema>;

/** `PUT /users/{id}/roles`: the user's complete role set. */
export const SetUserRolesSchema = z.object({ roleIds: z.array(z.uuid()).max(100) }).meta({ id: 'SetUserRoles' });
export type SetUserRoles = z.infer<typeof SetUserRolesSchema>;

// ---- groups ----

export const GroupSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    source: z.enum(['local', 'idp', 'scim']),
    /** Claim value for idp groups. */
    externalId: z.string().nullable(),
    memberCount: z.number().int(),
    createdAt: dateTime(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Group' });
export type Group = z.infer<typeof GroupSchema>;

export const GroupMemberSchema = z
  .object({ id: z.uuid(), displayName: z.string(), email: z.string().nullable(), status: UserStatusSchema })
  .meta({ id: 'GroupMember' });

export const GroupDetailSchema = GroupSchema.extend({ members: z.array(GroupMemberSchema) }).meta({ id: 'GroupDetail' });
export type GroupDetail = z.infer<typeof GroupDetailSchema>;

export const GroupPageSchema = cursorPage(GroupSchema).meta({ id: 'GroupPage' });
export const GroupListQuerySchema = PageQuerySchema.extend({ q: z.string().trim().max(200).optional() });

export const CreateGroupSchema = z
  .object({ name: z.string().trim().min(1).max(200), description: z.string().trim().max(2000).optional() })
  .meta({ id: 'CreateGroup' });
export type CreateGroup = z.infer<typeof CreateGroupSchema>;

export const UpdateGroupSchema = z
  .object({ name: z.string().trim().min(1).max(200).optional(), description: z.string().trim().max(2000).nullable().optional() })
  .meta({ id: 'UpdateGroup' });
export type UpdateGroup = z.infer<typeof UpdateGroupSchema>;

/** `PUT /groups/{id}/members` (local groups only): the complete member list. */
export const SetGroupMembersSchema = z.object({ userIds: z.array(z.uuid()).max(5000) }).meta({ id: 'SetGroupMembers' });
export type SetGroupMembers = z.infer<typeof SetGroupMembersSchema>;

// ---- roles and permissions ----

export const PermissionInfoSchema = z.object({ key: z.string(), description: z.string() }).meta({ id: 'PermissionInfo' });
export const PermissionListSchema = z.object({ items: z.array(PermissionInfoSchema) }).meta({ id: 'PermissionList' });

export const RoleSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    permissions: z.array(z.string()),
    /** System roles (admin, indexer, records-manager, auditor): not deletable, permissions fixed. */
    system: z.boolean(),
    userCount: z.number().int(),
    rowVersion: z.number().int(),
  })
  .meta({ id: 'Role' });
export type Role = z.infer<typeof RoleSchema>;

export const RoleListSchema = z.object({ items: z.array(RoleSchema) }).meta({ id: 'RoleList' });

export const CreateRoleSchema = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/, 'lowercase letters, digits and dashes'),
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().max(2000).optional(),
    permissions: z.array(z.string()).max(100).default([]),
  })
  .meta({ id: 'CreateRole' });
export type CreateRole = z.infer<typeof CreateRoleSchema>;

export const UpdateRoleSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    permissions: z.array(z.string()).max(100).optional(),
  })
  .meta({ id: 'UpdateRole' });
export type UpdateRole = z.infer<typeof UpdateRoleSchema>;

export const IdParamSchema = z.object({ id: z.uuid() });
