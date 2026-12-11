import { z } from 'zod';

export const UserSummarySchema = z
  .object({
    id: z.uuid(),
    displayName: z.string(),
    email: z.string().nullable(),
  })
  .meta({ id: 'UserSummary' });
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const TenantSummarySchema = z
  .object({
    slug: z.string(),
    name: z.string(),
  })
  .meta({ id: 'TenantSummary' });
export type TenantSummary = z.infer<typeof TenantSummarySchema>;

/** `GET /api/v1/me` (Phase 0: profile + tenant; roles, permissions and preferences arrive in Phase 1–2). */
export const MeSchema = z
  .object({
    user: UserSummarySchema,
    tenant: TenantSummarySchema,
    groups: z.array(z.object({ id: z.uuid(), name: z.string() })),
    roles: z.array(z.object({ id: z.uuid(), key: z.string(), name: z.string() })),
    /** D-16 permission keys, e.g. `admin.users`, `audit.read`. The UI gates admin navigation on them. */
    permissions: z.array(z.string()),
  })
  .meta({ id: 'Me' });
export type Me = z.infer<typeof MeSchema>;

/** `GET /auth/session` when signed in. Otherwise 401 problem+json. */
export const SessionSchema = z
  .object({
    authenticated: z.literal(true),
    user: UserSummarySchema,
    tenant: TenantSummarySchema,
    /** Absolute or idle expiry, whichever comes first (ISO-8601). */
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: 'Session' });
export type Session = z.infer<typeof SessionSchema>;

/** `POST /auth/logout` response: where the browser should go to end the IdP session. */
export const LogoutResultSchema = z
  .object({ redirectUrl: z.string().nullable() })
  .meta({ id: 'LogoutResult' });
export type LogoutResult = z.infer<typeof LogoutResultSchema>;

export const LoginQuerySchema = z.object({
  /** Same-origin path to return to after login, e.g. `/browse/123`. Anything else falls back to `/`. */
  returnTo: z.string().max(2048).optional(),
});
