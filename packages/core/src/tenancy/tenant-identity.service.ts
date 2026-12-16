import { Injectable } from '@nestjs/common';
import { sql } from '@dms/db';
import { KeycloakAdmin, KeycloakAdminError } from './keycloak-admin.js';
import { PlatformDbService } from './platform-db.js';
import type { ResolvedTenant } from './types.js';

export interface TenantIdentity {
  realm: string;
  issuer: string;
  clientId: string | null;
  /** The tenant signs in through an external identity provider (OIDC/SAML broker): users are managed there. */
  externalIdp: { alias: string; displayName: string } | null;
}

export class EmailTakenInIdpError extends Error {
  override name = 'EmailTakenInIdpError';
}

/**
 * The tenant's identity realm (T5.07): who manages its users, and creating an invited user in Keycloak. The only
 * way the rest of core reaches KeycloakAdmin and `tenant_idp` (platform tables stay inside tenancy).
 */
@Injectable()
export class TenantIdentityService {
  constructor(
    private readonly platform: PlatformDbService,
    private readonly kc: KeycloakAdmin,
  ) {}

  async identityOf(tenant: ResolvedTenant): Promise<TenantIdentity> {
    if (!tenant.oidc) throw new Error(`tenant ${tenant.slug} has no OIDC configuration`);
    const realm = /\/realms\/([^/]+)\/?$/.exec(tenant.oidc.issuer)?.[1] ?? `t-${tenant.slug}`;
    const idp = await this.platform.platformTx((trx) =>
      trx
        .selectFrom('tenant_idp')
        .select(['alias', 'display_name'])
        .where('tenant_id', '=', tenant.id)
        .where('kind', 'in', ['oidc', 'saml'])
        .where('enabled', '=', true)
        // Providers added through the admin API manage users only when asked (`managesUsers`); legacy rows (CLI) do.
        .where(sql<boolean>`coalesce(config->>'managesUsers', 'true') = 'true'`)
        .orderBy('alias')
        .executeTakeFirst(),
    );
    return {
      realm: decodeURIComponent(realm),
      issuer: tenant.oidc.issuer,
      clientId: tenant.oidc.clientId,
      externalIdp: idp ? { alias: idp.alias, displayName: idp.display_name } : null,
    };
  }

  /**
   * Create the user in the realm (must set a password at first sign-in), put it in `groups`, and send the
   * execute-actions email. Returns the Keycloak user id (the OIDC `sub`). Email delivery failures do not undo the
   * user (`emailSent: false`; an admin can resend from Keycloak).
   */
  async createInvitedUser(
    id: TenantIdentity,
    u: { email: string; firstName?: string; lastName?: string; groups: string[]; lifespanSeconds: number; requiredActions?: string[] },
  ): Promise<{ subject: string; emailSent: boolean }> {
    if (await this.kc.findUserByEmail(id.realm, u.email)) throw new EmailTakenInIdpError(u.email);
    let subject: string;
    try {
      subject = await this.kc.createInvitedUser(id.realm, { email: u.email, ...(u.firstName ? { firstName: u.firstName } : {}), ...(u.lastName ? { lastName: u.lastName } : {}), ...(u.requiredActions ? { requiredActions: u.requiredActions } : {}) });
    } catch (e) {
      if (e instanceof KeycloakAdminError && e.status === 409) throw new EmailTakenInIdpError(u.email);
      throw e;
    }
    try {
      for (const g of u.groups) await this.kc.addUserToGroup(id.realm, subject, g);
    } catch (e) {
      await this.kc.deleteUser(id.realm, subject).catch(() => undefined);
      throw e;
    }
    let emailSent = true;
    try {
      await this.kc.executeActionsEmail(id.realm, subject, u.requiredActions ?? ['UPDATE_PASSWORD'], u.lifespanSeconds, id.clientId ?? undefined);
    } catch {
      emailSent = false;
    }
    return { subject, emailSent };
  }

  async deleteUser(id: TenantIdentity, subject: string): Promise<void> {
    await this.kc.deleteUser(id.realm, subject);
  }
}
