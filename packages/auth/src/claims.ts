/** Identity extracted from ID/access token claims, used for JIT user provisioning (D-08). */
export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string | null;
  displayName: string;
  groups: string[];
}

export function claimsToIdentity(claims: Record<string, unknown>): OidcIdentity {
  const str = (k: string) => (typeof claims[k] === 'string' && claims[k] ? (claims[k] as string) : undefined);
  const iss = str('iss');
  const sub = str('sub');
  if (!iss || !sub) throw new Error('Token has no iss/sub');
  const given = str('given_name');
  const family = str('family_name');
  const displayName =
    str('name') ?? ([given, family].filter(Boolean).join(' ') || undefined) ?? str('preferred_username') ?? str('email') ?? sub;
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === 'string') : [];
  return { issuer: iss, subject: sub, email: str('email') ?? null, displayName, groups };
}
