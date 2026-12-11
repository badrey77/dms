/**
 * `pnpm tenant:create <slug> --name <name> [--admin-email <email>] [--idp oidc:<issuer> --idp-client-id <id>
 *   --idp-client-secret <secret> [--idp-alias <alias>] [--idp-name <label>]] [--user <username>[:<First Last>[:<email>[:<group,group>]]]]...
 *   [--password <pw>]`
 *
 * Idempotent tenant provisioning (T0.14, D-39 steps 1, 2, 4; KMS skipped in dev). Re-running is a no-op.
 *
 * Examples (Phase 0 demo):
 *   pnpm tenant:create acme --name "Acme Corp" --admin-email admin@acme.test \
 *     --user "alice:Alice Martin::finance,hr" --user "bob:Bob Brown::hr" --user "admin:Ada Admin" --password demo
 *   pnpm tenant:create globex --name "Globex Inc" --admin-email gina@globex.example \
 *     --idp oidc:http://auth.localhost:8180/realms/ext-globex --idp-client-id t-globex-broker \
 *     --idp-client-secret globex-broker-secret --idp-alias globex-sso --idp-name "Globex SSO"
 */
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadConfig } from '@dms/config';
import { CoreModule, ProvisioningService, type KcUser, type ProvisionTenantInput } from '@dms/core';

function usage(msg?: string): never {
  if (msg) console.error(`error: ${msg}\n`);
  console.error(
    'usage: pnpm tenant:create <slug> --name <name> [--admin-email <email>] [--idp oidc:<issuer> --idp-client-id <id> --idp-client-secret <secret> [--idp-alias <alias>] [--idp-name <label>]] [--user <username>[:<First Last>[:<email>[:<group,group>]]]]... [--password <pw>]',
  );
  process.exit(2);
}

export function parseTenantCreateArgs(argv: string[]): ProvisionTenantInput {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      'admin-email': { type: 'string' },
      idp: { type: 'string' },
      'idp-client-id': { type: 'string' },
      'idp-client-secret': { type: 'string' },
      'idp-alias': { type: 'string' },
      'idp-name': { type: 'string' },
      user: { type: 'string', multiple: true },
      password: { type: 'string' },
    },
  });
  const slug = positionals[0];
  if (!slug) usage('missing <slug>');
  if (!values.name) usage('missing --name');
  const input: ProvisionTenantInput = { slug, name: values.name, actor: 'cli' };
  if (values['admin-email']) input.adminEmail = values['admin-email'];
  if (values.idp) {
    const m = /^oidc:(.+)$/.exec(values.idp);
    if (!m) usage('--idp must be oidc:<issuer>');
    if (!values['idp-client-id'] || !values['idp-client-secret']) usage('--idp needs --idp-client-id and --idp-client-secret');
    input.idp = {
      issuer: m[1]!,
      clientId: values['idp-client-id'],
      clientSecret: values['idp-client-secret'],
      ...(values['idp-alias'] ? { alias: values['idp-alias'] } : {}),
      ...(values['idp-name'] ? { displayName: values['idp-name'] } : {}),
    };
  }
  if (values.user?.length) {
    input.localUsers = values.user.map((spec): KcUser => {
      const [username, full, email, groups] = spec.split(':');
      if (!username) usage(`bad --user ${spec}`);
      const [firstName, ...rest] = (full ?? username).split(' ');
      return {
        username,
        firstName: firstName ?? username,
        lastName: rest.join(' ') || slug,
        email: email || `${username}@${slug}.test`,
        ...(groups ? { groups: groups.split(',').map((g) => g.trim()).filter(Boolean) } : {}),
        ...(values.password ? { password: values.password } : {}),
      };
    });
  }
  return input;
}

async function main(): Promise<void> {
  const input = parseTenantCreateArgs(process.argv.slice(2));
  const env = loadConfig({ ...process.env, SERVICE_NAME: 'dms-cli' });

  @Module({ imports: [CoreModule.forRoot({ env, mode: 'standalone' })] })
  class CliModule {}

  const app = await NestFactory.createApplicationContext(CliModule, { logger: ['error', 'warn'] });
  try {
    const result = await app.get(ProvisioningService).provision(input);
    const touched = Object.entries(result.changed).some(([, v]) => (Array.isArray(v) ? v.length > 0 : v));
    console.log(
      [
        `tenant ${result.slug} ${touched ? 'provisioned' : 'already provisioned (no changes)'}`,
        `  id        ${result.tenantId}`,
        `  domain    ${result.domain}`,
        `  realm     ${result.realm}`,
        `  issuer    ${result.issuer}`,
        `  root      ${result.rootFolderId}`,
        `  changed   ${JSON.stringify(result.changed)}`,
      ].join('\n'),
    );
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
