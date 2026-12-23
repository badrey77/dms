/**
 * devMS bootstrap (no demo data): `node dist/cli/devms-bootstrap.js --slug <slug> --name <company> --admin-email <email> [--lang en|fr|ar]`
 *
 * Idempotent. Creates, when missing: the `platform` realm with one operator (password from DEVMS_OPERATOR_PASSWORD, set
 * only when the realm is created), the tenant (reusing ProvisioningService: realm, client, root folder, roles, ACL) and
 * its first admin (Keycloak user with a random temporary password and the UPDATE_PASSWORD required action). The admin
 * becomes tenant admin on first sign-in because its e-mail is the tenant's `adminEmail` (ensureBootstrapAdmin).
 *
 * stdout, one `KEY=value` per line (read by deploy/devms/devms.sh): DEVMS_TENANT, DEVMS_ADMIN_USER, DEVMS_ADMIN_CREATED,
 * DEVMS_ADMIN_PASSWORD (only when created), DEVMS_OPERATOR_CREATED. The temporary password is never logged or stored.
 */
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig, tenantOrigins, type Env } from '@dms/config';
import { CoreModule, KeycloakAdmin, ProvisioningService, smtpExtraOf, validateSlug, type ProvisionResult, type ProvisionTenantInput } from '@dms/core';

export const LANGS = ['en', 'fr', 'ar'] as const;
export type Lang = (typeof LANGS)[number];

export interface BootstrapArgs {
  slug: string;
  name: string;
  adminEmail: string;
  lang: Lang;
}

export function parseBootstrapArgs(argv: string[]): BootstrapArgs {
  const { values } = parseArgs({
    args: argv,
    options: { slug: { type: 'string' }, name: { type: 'string' }, 'admin-email': { type: 'string' }, lang: { type: 'string' } },
  });
  const need = (v: string | undefined, flag: string): string => {
    if (!v?.trim()) throw new Error(`missing --${flag}`);
    return v.trim();
  };
  const slug = need(values.slug, 'slug').toLowerCase();
  const bad = validateSlug(slug);
  if (bad) throw new Error(`invalid --slug: ${typeof bad === 'string' ? bad : 'not allowed'}`);
  const adminEmail = need(values['admin-email'], 'admin-email');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) throw new Error(`invalid --admin-email: ${adminEmail}`);
  const lang = (values.lang ?? 'en') as Lang;
  if (!LANGS.includes(lang)) throw new Error(`invalid --lang: ${lang} (en, fr or ar)`);
  return { slug, name: need(values.name, 'name'), adminEmail, lang };
}

/** 24 chars, letters and digits only (typeable from a terminal), at least one of each class. */
export function generatePassword(bytes: (n: number) => Buffer = randomBytes): string {
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digit = '23456789';
  const all = lower + upper + digit;
  const pick = (set: string, b: number): string => set[b % set.length]!;
  const raw = bytes(24);
  const chars = [...raw].map((b) => pick(all, b));
  chars[0] = pick(lower, raw[0]!);
  chars[1] = pick(upper, raw[1]!);
  chars[2] = pick(digit, raw[2]!);
  return chars.join('');
}

export type KcPort = Pick<KeycloakAdmin, 'realmExists' | 'createRealm' | 'findUserByEmail' | 'createInvitedUser' | 'setPassword' | 'updateRealm'>;

export interface BootstrapDeps {
  kc: KcPort;
  provision: (input: ProvisionTenantInput) => Promise<Pick<ProvisionResult, 'realm' | 'slug'>>;
  env: Pick<Env, 'KEYCLOAK_SSL_REQUIRED' | 'KEYCLOAK_SMTP_HOST' | 'KEYCLOAK_SMTP_PORT' | 'KEYCLOAK_SMTP_FROM' | 'KEYCLOAK_SMTP_USER' | 'KEYCLOAK_SMTP_PASSWORD' | 'KEYCLOAK_SMTP_SECURITY' | 'TENANT_ORIGINS' | 'BASE_DOMAIN' | 'PLATFORM_REALM'>;
  /** Parsed infra/keycloak/realms/platform.json. */
  platformTemplate: Record<string, unknown>;
  operatorPassword?: string | undefined;
  newPassword?: () => string;
}

export interface BootstrapResult {
  slug: string;
  adminUser: string;
  adminCreated: boolean;
  adminPassword?: string;
  operatorCreated: boolean;
}

/** The platform realm for a real deployment: operator from DEVMS_OPERATOR_PASSWORD, redirect URIs of the platform host, real SMTP. */
export function renderPlatformRealm(template: Record<string, unknown>, o: { env: BootstrapDeps['env']; operatorPassword: string }): Record<string, unknown> {
  const { env } = o;
  const origins = tenantOrigins(env, 'platform');
  const clients = (template.clients as Record<string, unknown>[]).map((c) =>
    c.clientId === 'dms-console' ? { ...c, redirectUris: origins.map((x) => `${x}/*`), webOrigins: origins } : c,
  );
  const users = (template.users as Record<string, unknown>[]).map((u) => ({
    ...u,
    email: `operator@${env.BASE_DOMAIN}`,
    firstName: 'Platform', // the template's demo name ("Olga") is not for real installs
    lastName: 'Operator',
    credentials: [{ type: 'password', value: o.operatorPassword, temporary: false }],
  }));
  return {
    ...template,
    realm: env.PLATFORM_REALM,
    sslRequired: env.KEYCLOAK_SSL_REQUIRED ?? 'external',
    smtpServer: {
      host: env.KEYCLOAK_SMTP_HOST,
      port: String(env.KEYCLOAK_SMTP_PORT),
      from: env.KEYCLOAK_SMTP_FROM ?? `platform@${env.BASE_DOMAIN}`,
      fromDisplayName: 'DMS Platform',
      ...smtpExtraOf(env).smtpExtra,
    },
    clients,
    users,
  };
}

export async function runBootstrap(deps: BootstrapDeps, args: BootstrapArgs): Promise<BootstrapResult> {
  const { kc, env } = deps;
  let operatorCreated = false;
  if (!(await kc.realmExists(env.PLATFORM_REALM))) {
    if (!deps.operatorPassword) throw new Error('DEVMS_OPERATOR_PASSWORD is required to create the platform realm');
    await kc.createRealm(renderPlatformRealm(deps.platformTemplate, { env, operatorPassword: deps.operatorPassword }));
    operatorCreated = true;
  }

  const tenant = await deps.provision({ slug: args.slug, name: args.name, adminEmail: args.adminEmail, actor: 'devms' });

  if (args.lang !== 'en') await kc.updateRealm(tenant.realm, { defaultLocale: args.lang });

  let adminCreated = false;
  let adminPassword: string | undefined;
  if (!(await kc.findUserByEmail(tenant.realm, args.adminEmail))) {
    adminPassword = (deps.newPassword ?? generatePassword)();
    const id = await kc.createInvitedUser(tenant.realm, { email: args.adminEmail, requiredActions: ['UPDATE_PASSWORD'] });
    await kc.setPassword(tenant.realm, id, adminPassword, true);
    adminCreated = true;
  }
  return { slug: tenant.slug, adminUser: args.adminEmail.toLowerCase(), adminCreated, ...(adminPassword && { adminPassword }), operatorCreated };
}

export function formatResult(r: BootstrapResult): string {
  return [
    `DEVMS_TENANT=${r.slug}`,
    `DEVMS_ADMIN_USER=${r.adminUser}`,
    `DEVMS_ADMIN_CREATED=${r.adminCreated ? 1 : 0}`,
    ...(r.adminPassword ? [`DEVMS_ADMIN_PASSWORD=${r.adminPassword}`] : []),
    `DEVMS_OPERATOR_CREATED=${r.operatorCreated ? 1 : 0}`,
  ].join('\n');
}

async function main(): Promise<void> {
  let args: BootstrapArgs;
  try {
    args = parseBootstrapArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${(e as Error).message}\nusage: devms-bootstrap --slug <slug> --name <company> --admin-email <email> [--lang en|fr|ar]`);
    process.exit(2);
  }
  const env = loadConfig({ ...process.env, SERVICE_NAME: 'dms-devms-bootstrap' });
  if (env.DEV_CLOCK) throw new Error('DEV_CLOCK must not be set in a devMS install');

  @Module({ imports: [CoreModule.forRoot({ env, mode: 'standalone' })] })
  class CliModule {}

  const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error', 'warn'] });
  try {
    const provisioning = app.get(ProvisioningService);
    const templatePath = process.env.PLATFORM_REALM_TEMPLATE ?? new URL('../../../../infra/keycloak/realms/platform.json', import.meta.url);
    const result = await runBootstrap(
      {
        kc: app.get(KeycloakAdmin),
        provision: (i) => provisioning.provision(i),
        env,
        platformTemplate: JSON.parse(await readFile(templatePath, 'utf8')) as Record<string, unknown>,
        operatorPassword: process.env.DEVMS_OPERATOR_PASSWORD,
      },
      args,
    );
    console.log(formatResult(result));
  } finally {
    await app.close();
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop() ?? '')) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
