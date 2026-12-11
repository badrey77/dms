/**
 * Principals (T2.04): who an ACL entry is for. `everyone` = every authenticated user of the tenant (D-32),
 * shown as "All users" / "Authenticated users". `GET /principals?q=` searches users, groups and roles.
 */
import { z } from 'zod';

export const PRINCIPAL_TYPES = ['user', 'group', 'role', 'everyone'] as const;
export const PrincipalTypeSchema = z.enum(PRINCIPAL_TYPES);
export type PrincipalType = z.infer<typeof PrincipalTypeSchema>;

/** A resolved principal, for display. `id` is null for `everyone`. */
export const PrincipalSchema = z
  .object({
    type: PrincipalTypeSchema,
    id: z.uuid().nullable(),
    displayName: z.string(),
    /** Email (users), role key (roles), `idp`/`local` (groups); null for everyone. */
    secondary: z.string().nullable(),
    /** Users only: `disabled` users still show in ACLs but cannot sign in. */
    status: z.enum(['active', 'disabled']).nullable(),
  })
  .meta({ id: 'Principal' });
export type Principal = z.infer<typeof PrincipalSchema>;

export const PrincipalSearchQuerySchema = z.object({
  q: z.string().trim().max(200).default(''),
  /** Comma-separated subset of user,group,role,everyone. Default: all. */
  types: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (!v) return [...PRINCIPAL_TYPES];
      const parts = v.split(',').map((s) => s.trim()).filter(Boolean);
      for (const p of parts) {
        if (!(PRINCIPAL_TYPES as readonly string[]).includes(p)) {
          ctx.addIssue({ code: 'custom', message: `Unknown principal type ${p}` });
          return z.NEVER;
        }
      }
      return parts as PrincipalType[];
    }),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const PrincipalListSchema = z.object({ items: z.array(PrincipalSchema) }).meta({ id: 'PrincipalList' });
export type PrincipalList = z.infer<typeof PrincipalListSchema>;
