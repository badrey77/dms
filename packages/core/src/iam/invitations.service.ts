import { Injectable, Logger } from '@nestjs/common';
import { newId, type Invitation, type InviteUser } from '@dms/contracts';
import { MembershipChanged } from '@dms/contracts/events';
import { sql } from '@dms/db';
import type { SqlBool } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';
import { OutboxService } from '../platform/outbox.service.js';
import { assertUserQuota } from '../tenancy/quota-check.js';
import { EmailTakenInIdpError, TenantIdentityService } from '../tenancy/tenant-identity.service.js';
import { AclCache } from './acl-cache.js';
import { AuthorizationService } from './authorization.service.js';
import { IdentityAdminService } from './identity-admin.service.js';

/** How long the "set your password" link is valid. */
export const INVITATION_LIFESPAN_SECONDS = 72 * 3600;

/**
 * Invite a user (T5.07, phase5-interfaces §6): create the user in the tenant's Keycloak realm, send the
 * execute-actions email (UPDATE_PASSWORD) through the realm's SMTP, and pre-provision the app user keyed by the
 * Keycloak subject with roles and groups. The first login (JIT, `UsersService.upsertFromIdentity`) attaches to it.
 *
 * - 409 `EMAIL_TAKEN` when a user with this email exists in the app or in the realm.
 * - 422 `EXTERNAL_IDP_MANAGED` when the tenant signs in through an external identity provider: its users are
 *   created there (or by SCIM), never by the app.
 */
@Injectable()
export class InvitationsService {
  readonly #log = new Logger('InvitationsService');

  constructor(
    private readonly db: TenantDb,
    private readonly ctx: RequestContext,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly cache: AclCache,
    private readonly identity: TenantIdentityService,
    private readonly admin: IdentityAdminService,
  ) {}

  async invite(input: InviteUser): Promise<Invitation> {
    const me = await this.authz.requirePermission('admin.users', { type: 'user' });
    const tenant = this.ctx.requireTenant();
    const email = input.email.trim();
    const roleIds = [...new Set(input.roleIds ?? [])];
    const groupIds = [...new Set(input.groupIds ?? [])];
    // Validate everything the app knows before touching Keycloak.
    const groups = await this.db.read(async (trx) => {
      const taken = await trx.selectFrom('user').select('id').where(sql<SqlBool>`lower(email) = ${email.toLowerCase()}`).executeTakeFirst();
      if (taken) throw new AppError('EMAIL_TAKEN', `A user with the email ${email} already exists`);
      await assertUserQuota(trx);
      if (roleIds.length) {
        const n = await trx.selectFrom('role').select('id').where('id', 'in', roleIds).execute();
        if (n.length !== roleIds.length) throw new AppError('VALIDATION_FAILED', 'Unknown role', { errors: [{ path: 'roleIds', message: 'one or more roles do not exist' }] });
      }
      if (!groupIds.length) return [];
      const gs = await trx.selectFrom('group').select(['id', 'source', 'external_id']).where('id', 'in', groupIds).execute();
      if (gs.length !== groupIds.length) throw new AppError('VALIDATION_FAILED', 'Unknown group', { errors: [{ path: 'groupIds', message: 'one or more groups do not exist' }] });
      return gs;
    });
    const id = await this.identity.identityOf(tenant);
    if (id.externalIdp) {
      throw new AppError('EXTERNAL_IDP_MANAGED', `Users of this workspace sign in with ${id.externalIdp.displayName}: create them there`);
    }
    const [firstName, ...rest] = (input.displayName ?? '').trim().split(/\s+/).filter(Boolean);
    let created: { subject: string; emailSent: boolean };
    try {
      created = await this.identity.createInvitedUser(id, {
        email,
        ...(firstName ? { firstName } : {}),
        ...(rest.length ? { lastName: rest.join(' ') } : {}),
        // idp groups live in Keycloak too, so the group claim keeps them at login (group sync); local groups are app-only.
        groups: groups.filter((g) => g.source === 'idp' && g.external_id).map((g) => g.external_id!.replace(/^\/+/, '')),
        lifespanSeconds: INVITATION_LIFESPAN_SECONDS,
      });
    } catch (e) {
      if (e instanceof EmailTakenInIdpError) throw new AppError('EMAIL_TAKEN', `A user with the email ${email} already exists`);
      throw e;
    }
    const expiresAt = new Date(Date.now() + INVITATION_LIFESPAN_SECONDS * 1000).toISOString();
    try {
      return await this.db.tx(async (trx) => {
        const userId = newId();
        await trx
          .insertInto('user')
          .values({
            tenant_id: sql<string>`app_current_tenant()`,
            id: userId,
            oidc_issuer: id.issuer,
            oidc_subject: created.subject,
            email,
            display_name: input.displayName?.trim() || email.split('@')[0]!,
            invited_at: sql<Date>`now()`,
            invited_by: me.userId,
          })
          .execute();
        if (roleIds.length) {
          await trx
            .insertInto('user_role')
            .values(roleIds.map((role_id) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), user_id: userId, role_id, granted_by: me.userId })))
            .execute();
        }
        if (groupIds.length) {
          await trx.insertInto('group_member').values(groupIds.map((group_id) => ({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), group_id, user_id: userId }))).execute();
        }
        await this.audit.record(trx, {
          action: 'user.invited',
          resourceType: 'user',
          resourceId: userId,
          details: { email, roleIds, groupIds, emailSent: created.emailSent, expiresAt },
        });
        await this.outbox.emit(trx, MembershipChanged, {
          aggregateId: userId,
          payload: { userId, source: 'admin', addedGroupIds: groupIds, removedGroupIds: [], addedRoleIds: roleIds, removedRoleIds: [] },
        });
        await this.cache.notify(trx, tenant.id, userId);
        return { user: await this.admin.adminUserIn(trx, userId), emailSent: created.emailSent, expiresAt };
      });
    } catch (e) {
      // The app row failed (e.g. a concurrent invite): do not leave an orphan in the realm.
      await this.identity.deleteUser(id, created.subject).catch((err: Error) => this.#log.warn(`could not delete Keycloak user ${created.subject}: ${err.message}`));
      const code = (e as { code?: string }).code;
      if (code === '23505') throw new AppError('EMAIL_TAKEN', `A user with the email ${email} already exists`);
      throw e;
    }
  }
}
