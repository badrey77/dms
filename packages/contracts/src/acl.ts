/**
 * ACL API (T2.04, D-02, CONC §2.1). Shared ACL objects, copy-on-break inheritance, allow-only entries.
 *
 * `GET /folders/{id}/acl`, `GET /documents/{id}/acl` (READ_META) → ResourceAcl + `ETag: W/"<rowVersion>"`.
 * `PUT /folders/{id}/acl`, `PUT /documents/{id}/acl` (MANAGE_ACL, If-Match) with UpdateResourceAcl:
 *   - `{inherit: true}` restores inheritance (the resource points at its parent's ACL again);
 *   - `{inherit: false}` without entries breaks inheritance by copying the parent's entries (no-op when the
 *     resource already has its own ACL);
 *   - `{inherit: false, entries}` sets the resource's own (private) ACL to exactly these entries (breaking
 *     inheritance first when needed; a named ACL is never edited through a resource);
 *   - `{inherit: false, aclId}` points the resource at a named (shared) ACL.
 * Inheriting descendants follow (ltree re-point). Emits `acl.changed` / `acl.reassigned`; audited `acl.changed`.
 */
import { z } from 'zod';
import { PrincipalSchema, PrincipalTypeSchema } from './principals.js';
import { RightsSchema } from './rights.js';

export const PRESET_NAMES = ['viewer', 'reader', 'contributor', 'editor', 'owner'] as const;
export const PresetNameSchema = z.enum(PRESET_NAMES);

export const AclEntrySchema = z
  .object({
    principal: PrincipalSchema,
    rights: RightsSchema,
    /** The preset whose rights equal `rights` exactly, else null (custom). */
    preset: PresetNameSchema.nullable(),
  })
  .meta({ id: 'AclEntry' });
export type AclEntry = z.infer<typeof AclEntrySchema>;

const ResourceRefSchema = z.object({ type: z.enum(['folder', 'document']), id: z.uuid(), name: z.string() });

export const ResourceAclSchema = z
  .object({
    resource: ResourceRefSchema,
    aclId: z.uuid(),
    /** Set for a named (shared) ACL, null for a private or inherited one. */
    aclName: z.string().nullable(),
    /** True when the resource uses its parent's ACL. The root is never inherited. */
    inherited: z.boolean(),
    /** Where the entries come from when inherited: the nearest ancestor folder with its own ACL. */
    inheritedFrom: ResourceRefSchema.nullable(),
    entries: z.array(AclEntrySchema),
    /** The caller's effective rights on the resource. */
    rights: RightsSchema,
    /** Version of the ACL object; the ETag (`W/"<rowVersion>"`) for PUT If-Match. */
    rowVersion: z.number().int(),
  })
  .meta({ id: 'ResourceAcl' });
export type ResourceAcl = z.infer<typeof ResourceAclSchema>;

export const AclEntryInputSchema = z
  .object({
    principalType: PrincipalTypeSchema,
    /** Required except for `everyone`. */
    principalId: z.uuid().nullable().optional(),
    /** Wire names (at least one). Use a preset's rights for the UI presets. */
    rights: RightsSchema.min(1),
  })
  .refine((e) => (e.principalType === 'everyone') === (e.principalId == null), {
    message: 'principalId is required, except for principalType everyone (null)',
    path: ['principalId'],
  })
  .meta({ id: 'AclEntryInput' });
export type AclEntryInput = z.infer<typeof AclEntryInputSchema>;

export const UpdateResourceAclSchema = z
  .object({
    inherit: z.boolean(),
    entries: z.array(AclEntryInputSchema).max(200).optional(),
    aclId: z.uuid().optional(),
  })
  .refine((b) => !(b.inherit && (b.entries || b.aclId)), { message: 'inherit: true takes no entries or aclId', path: ['inherit'] })
  .refine((b) => !(b.entries && b.aclId), { message: 'Send entries or aclId, not both', path: ['aclId'] })
  .meta({ id: 'UpdateResourceAcl' });
export type UpdateResourceAcl = z.infer<typeof UpdateResourceAclSchema>;

/** `GET …/effective-rights?principalType=&principalId=`: rights of a principal (default: the caller). */
export const EffectiveRightsQuerySchema = z.object({
  principalType: z.enum(['user', 'group', 'role', 'everyone']).optional(),
  principalId: z.uuid().optional(),
});

export const EffectiveRightsSchema = z
  .object({
    principal: PrincipalSchema,
    /** Rights after the ACL and, for documents, the status/lock/hold overlays (overlays only for users). */
    rights: RightsSchema,
    /** Rights from the ACL alone. */
    aclRights: RightsSchema,
  })
  .meta({ id: 'EffectiveRights' });
export type EffectiveRights = z.infer<typeof EffectiveRightsSchema>;

// ---- named ACLs (`/acls`, permission admin.acls for writes) ----

export const NamedAclSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    entries: z.array(AclEntrySchema),
    /** Folders and documents pointing at it. */
    usage: z.object({ folders: z.number().int(), documents: z.number().int() }),
    rowVersion: z.number().int(),
    updatedAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: 'NamedAcl' });
export type NamedAcl = z.infer<typeof NamedAclSchema>;

export const NamedAclListSchema = z.object({ items: z.array(NamedAclSchema) }).meta({ id: 'NamedAclList' });

export const CreateNamedAclSchema = z
  .object({ name: z.string().trim().min(1).max(200), entries: z.array(AclEntryInputSchema).min(1).max(200) })
  .meta({ id: 'CreateNamedAcl' });
export type CreateNamedAcl = z.infer<typeof CreateNamedAclSchema>;

export const UpdateNamedAclSchema = z
  .object({ name: z.string().trim().min(1).max(200).optional(), entries: z.array(AclEntryInputSchema).min(1).max(200).optional() })
  .meta({ id: 'UpdateNamedAcl' });
export type UpdateNamedAcl = z.infer<typeof UpdateNamedAclSchema>;

export const AclIdParamSchema = z.object({ id: z.uuid() });
