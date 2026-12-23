import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** Default template location in the repo (infra/keycloak, D-35). Override with KEYCLOAK_REALM_TEMPLATE. */
export const DEFAULT_REALM_TEMPLATE = fileURLToPath(new URL('../../../../infra/keycloak/tenant-realm-template.json', import.meta.url));

export interface RealmTemplateVars {
  slug: string;
  tenantName: string;
  clientSecret: string;
  smtpHost: string;
  smtpPort: string;
  sslRequired: string;
  /** Sender of the realm's mails; default `no-reply@<slug>.dms.localhost`. */
  smtpFrom?: string;
  /** Extra Keycloak `smtpServer` fields (auth, user, password, starttls, ssl) for a real SMTP server. */
  smtpExtra?: Record<string, string>;
  /** Browser origins of the tenant, e.g. http://acme.localhost:8080. */
  origins: string[];
}

export async function loadRealmTemplate(path = process.env.KEYCLOAK_REALM_TEMPLATE ?? DEFAULT_REALM_TEMPLATE): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

/**
 * Render the tenant realm: `${var}` placeholders are replaced in every string; an array entry containing
 * `${origin}` is expanded once per origin; a string attribute containing `${origin}` becomes a `##`-joined
 * list (Keycloak's multi-value attribute syntax, e.g. post.logout.redirect.uris).
 */
export function renderRealmTemplate(template: unknown, vars: RealmTemplateVars): Record<string, unknown> {
  const scalars: Record<string, string> = {
    slug: vars.slug,
    tenantName: vars.tenantName,
    clientSecret: vars.clientSecret,
    smtpHost: vars.smtpHost,
    smtpPort: vars.smtpPort,
    sslRequired: vars.sslRequired,
    smtpFrom: vars.smtpFrom ?? `no-reply@${vars.slug}.dms.localhost`,
  };
  const sub = (s: string, origin?: string) =>
    s.replace(/\$\{(\w+)\}/g, (m, k: string) => (k === 'origin' ? (origin ?? m) : (scalars[k] ?? m)));

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      if (node.includes('${origin}')) return vars.origins.map((o) => sub(node, o)).join('##');
      return sub(node);
    }
    if (Array.isArray(node)) {
      return node.flatMap((item) =>
        typeof item === 'string' && item.includes('${origin}') ? vars.origins.map((o) => sub(item, o)) : [walk(item)],
      );
    }
    if (node && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  const out = walk(template) as Record<string, unknown>;
  if (vars.smtpExtra && out.smtpServer && typeof out.smtpServer === 'object') {
    out.smtpServer = { ...(out.smtpServer as Record<string, unknown>), ...vars.smtpExtra };
  }
  const leftover = JSON.stringify(out).match(/\$\{\w+\}/);
  if (leftover) throw new Error(`Unresolved realm template placeholder ${leftover[0]}`);
  return out;
}

type RealmRep = { attributes?: Record<string, string>; supportedLocales?: string[]; defaultLocale?: string; loginTheme?: string };

/**
 * The partial update that brings a realm provisioned from an older template (`dms.templateVersion`, absent = 1)
 * to the template's version, or null when it is current. Only what a template version introduced is applied:
 * v2 = login localization (en/fr/ar, the realm's own locales kept) and the DMS login theme.
 */
export function realmUpgradePatch(
  template: unknown,
  current: Record<string, unknown>,
): { from: number; to: number; patch: Record<string, unknown> } | null {
  const t = template as RealmRep;
  const c = current as RealmRep;
  const to = Number(t.attributes?.['dms.templateVersion'] ?? 1);
  const from = Number(c.attributes?.['dms.templateVersion'] ?? 1);
  if (from >= to) return null;
  return {
    from,
    to,
    patch: {
      loginTheme: t.loginTheme,
      internationalizationEnabled: true,
      supportedLocales: [...new Set([...(c.supportedLocales ?? []), ...(t.supportedLocales ?? [])])],
      defaultLocale: c.defaultLocale || t.defaultLocale,
      attributes: { ...c.attributes, 'dms.templateVersion': String(to) },
    },
  };
}
