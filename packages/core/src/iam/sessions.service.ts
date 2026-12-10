import { Inject, Injectable } from '@nestjs/common';
import { Sealer, randomToken, sha256, type TokenSet } from '@dms/auth';
import type { Env } from '@dms/config';
import { newId } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { ENV } from '../platform/tokens.js';

export interface SessionRecord {
  id: string;
  tenantId: string;
  userId: string;
  csrfToken: string;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  accessExpiresAt: Date | null;
  refreshToken: string | null;
  idToken: string | null;
}

/**
 * Server-side BFF sessions (D-08): tenant-owned `web_session`, looked up by the sha256 of the cookie token
 * inside the Host tenant's transaction, so a cookie of another tenant simply does not exist here (D-35).
 */
@Injectable()
export class SessionsService {
  readonly #sealer: Sealer;
  readonly #idleMs: number;
  readonly #absoluteMs: number;

  constructor(@Inject(ENV) env: Env) {
    this.#sealer = new Sealer(env.SECRETS_KEY, 'session-tokens');
    this.#idleMs = env.SESSION_IDLE_MINUTES * 60_000;
    this.#absoluteMs = env.SESSION_ABSOLUTE_HOURS * 3_600_000;
  }

  /** Create a session; returns the opaque cookie token (only its hash is stored). */
  async create(trx: Tx, input: { tenantId: string; userId: string; tokens: TokenSet; userAgent?: string }): Promise<{ token: string; session: SessionRecord }> {
    const token = randomToken(32);
    const now = Date.now();
    const row = {
      tenant_id: input.tenantId,
      id: newId(),
      token_hash: sha256(token),
      user_id: input.userId,
      csrf_token: randomToken(24),
      access_token_enc: this.#sealer.seal(input.tokens.accessToken),
      refresh_token_enc: input.tokens.refreshToken ? this.#sealer.seal(input.tokens.refreshToken) : null,
      id_token_enc: input.tokens.idToken ? this.#sealer.seal(input.tokens.idToken) : null,
      access_expires_at: input.tokens.accessExpiresAt ? new Date(input.tokens.accessExpiresAt) : null,
      idle_expires_at: new Date(now + this.#idleMs),
      absolute_expires_at: new Date(now + this.#absoluteMs),
      user_agent: input.userAgent?.slice(0, 512) ?? null,
    };
    await trx.insertInto('web_session').values(row).execute();
    return { token, session: this.toRecord(row) };
  }

  /** The live session for a cookie token, or undefined (unknown, other tenant, or expired). */
  async findByToken(trx: Tx, token: string): Promise<SessionRecord | undefined> {
    const row = await trx.selectFrom('web_session').selectAll().where('token_hash', '=', sha256(token)).executeTakeFirst();
    if (!row) return undefined;
    const now = Date.now();
    if (row.idle_expires_at.getTime() <= now || row.absolute_expires_at.getTime() <= now) {
      await trx.deleteFrom('web_session').where('id', '=', row.id).execute();
      return undefined;
    }
    return this.toRecord(row);
  }

  /** Slide the idle expiry (never past the absolute expiry). */
  async touch(trx: Tx, s: SessionRecord): Promise<SessionRecord> {
    const idle = new Date(Math.min(Date.now() + this.#idleMs, s.absoluteExpiresAt.getTime()));
    await trx.updateTable('web_session').set({ idle_expires_at: idle, last_seen_at: new Date() }).where('id', '=', s.id).execute();
    return { ...s, idleExpiresAt: idle };
  }

  async updateTokens(trx: Tx, s: SessionRecord, tokens: TokenSet): Promise<SessionRecord> {
    const set = {
      access_token_enc: this.#sealer.seal(tokens.accessToken),
      access_expires_at: tokens.accessExpiresAt ? new Date(tokens.accessExpiresAt) : null,
      ...(tokens.refreshToken ? { refresh_token_enc: this.#sealer.seal(tokens.refreshToken) } : {}),
      ...(tokens.idToken ? { id_token_enc: this.#sealer.seal(tokens.idToken) } : {}),
    };
    await trx.updateTable('web_session').set(set).where('id', '=', s.id).execute();
    return {
      ...s,
      accessExpiresAt: set.access_expires_at,
      refreshToken: tokens.refreshToken ?? s.refreshToken,
      idToken: tokens.idToken ?? s.idToken,
    };
  }

  async delete(trx: Tx, id: string): Promise<void> {
    await trx.deleteFrom('web_session').where('id', '=', id).execute();
  }

  expiresAt(s: SessionRecord): Date {
    return s.idleExpiresAt < s.absoluteExpiresAt ? s.idleExpiresAt : s.absoluteExpiresAt;
  }

  private toRecord(r: {
    id: string;
    tenant_id: string;
    user_id: string;
    csrf_token: string;
    idle_expires_at: Date;
    absolute_expires_at: Date;
    access_expires_at: Date | null;
    refresh_token_enc: string | null;
    id_token_enc: string | null;
  }): SessionRecord {
    return {
      id: r.id,
      tenantId: r.tenant_id,
      userId: r.user_id,
      csrfToken: r.csrf_token,
      idleExpiresAt: r.idle_expires_at,
      absoluteExpiresAt: r.absolute_expires_at,
      accessExpiresAt: r.access_expires_at,
      refreshToken: this.#sealer.open(r.refresh_token_enc),
      idToken: this.#sealer.open(r.id_token_enc),
    };
  }
}
