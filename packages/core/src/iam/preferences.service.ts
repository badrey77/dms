import { Injectable } from '@nestjs/common';
import { applyPreferencesPatch, ifMatchSatisfied, newId, resolvePreferences, type Preferences, type PreferencesPatch } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { AuditService } from '../audit/audit.service.js';
import { RequestContext } from '../context/request-context.js';
import { AppError } from '../platform/errors.js';
import { TenantDb } from '../platform/database.js';

export interface PreferencesResult {
  preferences: Preferences;
  /** `user_preference.row_version`; 0 before the first change. */
  etag: number;
}

/**
 * Per-user preferences (T3.03): `user_preference.prefs` stores only what the user changed; reads fill in the
 * defaults (`resolvePreferences`, @dms/contracts), so new keys get their default without a migration.
 */
@Injectable()
export class PreferencesService {
  constructor(
    private readonly ctx: RequestContext,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
  ) {}

  get(): Promise<PreferencesResult> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.read((trx) => this.load(trx, userId));
  }

  /** In the caller's transaction (`GET /me`). */
  async load(trx: Tx, userId: string): Promise<PreferencesResult> {
    const row = await trx.selectFrom('user_preference').select(['prefs', 'row_version']).where('user_id', '=', userId).executeTakeFirst();
    return { preferences: resolvePreferences(row?.prefs ?? {}), etag: row?.row_version ?? 0 };
  }

  /** `PATCH /me/preferences`: deep merge; `If-Match` optional (412 when stale). Audited `user.preferences_updated`. */
  async patch(patch: PreferencesPatch, ifMatch: string | undefined): Promise<PreferencesResult> {
    const userId = this.ctx.requirePrincipal().userId;
    return this.db.tx(async (trx) => {
      // Create the row first so concurrent first PATCHes serialize on it.
      await trx
        .insertInto('user_preference')
        .values({ tenant_id: sql<string>`app_current_tenant()`, id: newId(), user_id: userId })
        .onConflict((oc) => oc.columns(['tenant_id', 'user_id']).doNothing())
        .execute();
      const row = await trx.selectFrom('user_preference').select(['prefs', 'row_version']).where('user_id', '=', userId).forUpdate().executeTakeFirstOrThrow();
      if (ifMatchSatisfied(ifMatch, row.row_version) === false) {
        throw new AppError('VERSION_CONFLICT', 'Your preferences changed since you loaded them', { currentRowVersion: row.row_version });
      }
      const { prefs, keys } = applyPreferencesPatch((row.prefs ?? {}) as Record<string, unknown>, patch);
      if (!keys.length) return { preferences: resolvePreferences(row.prefs), etag: row.row_version };
      const upd = await trx
        .updateTable('user_preference')
        .set({ prefs: JSON.stringify(prefs), row_version: sql<number>`row_version + 1` })
        .where('user_id', '=', userId)
        .returning(['prefs', 'row_version'])
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'user.preferences_updated', resourceType: 'user', resourceId: userId, details: { keys } });
      return { preferences: resolvePreferences(upd.prefs), etag: upd.row_version };
    });
  }
}
