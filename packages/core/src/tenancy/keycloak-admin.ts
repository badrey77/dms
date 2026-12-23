import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';

export class KeycloakAdminError extends Error {
  override name = 'KeycloakAdminError';
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface KcUser {
  username: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  password?: string;
  groups?: string[];
}

export interface KcIdentityProvider {
  alias: string;
  displayName: string;
  providerId: 'oidc' | 'saml';
  enabled?: boolean;
  trustEmail?: boolean;
  config: Record<string, string>;
}

/**
 * Minimal Keycloak Admin REST client for realm provisioning (D-35, D-39). Authenticates as the master-realm
 * admin with admin-cli; talks to KEYCLOAK_INTERNAL_URL.
 */
@Injectable()
export class KeycloakAdmin {
  readonly #base: string;
  #token: { value: string; until: number } | undefined;

  constructor(@Inject(ENV) private readonly env: Env) {
    this.#base = (env.KEYCLOAK_ADMIN_URL ?? env.KEYCLOAK_INTERNAL_URL).replace(/\/$/, '');
  }

  private async token(): Promise<string> {
    if (this.#token && this.#token.until > Date.now()) return this.#token.value;
    const res = await fetch(`${this.#base}/realms/master/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: 'admin-cli',
        username: this.env.KEYCLOAK_ADMIN_USER,
        password: this.env.KEYCLOAK_ADMIN_PASSWORD,
      }),
    });
    if (!res.ok) throw new KeycloakAdminError(`Keycloak admin login failed: ${res.status}`, res.status);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.#token = { value: body.access_token, until: Date.now() + (body.expires_in - 10) * 1000 };
    return body.access_token;
  }

  private async call(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${this.#base}/admin/realms${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return res;
  }

  private async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.call(method, path, body);
    if (!res.ok) throw new KeycloakAdminError(`${method} ${path} → ${res.status} ${await res.text()}`, res.status);
    return (await res.json()) as T;
  }

  private async ok(method: string, path: string, body?: unknown, allow: number[] = []): Promise<number> {
    const res = await this.call(method, path, body);
    if (!res.ok && !allow.includes(res.status)) {
      throw new KeycloakAdminError(`${method} ${path} → ${res.status} ${await res.text()}`, res.status);
    }
    return res.status;
  }

  async realmExists(realm: string): Promise<boolean> {
    const res = await this.call('GET', `/${encodeURIComponent(realm)}`);
    if (res.status === 404) return false;
    if (!res.ok) throw new KeycloakAdminError(`GET realm ${realm} → ${res.status}`, res.status);
    return true;
  }

  async createRealm(representation: Record<string, unknown>): Promise<void> {
    await this.ok('POST', '', representation, [409]);
  }

  async deleteRealm(realm: string): Promise<void> {
    await this.ok('DELETE', `/${encodeURIComponent(realm)}`, undefined, [404]);
  }

  /** The secret of a confidential client, or null when the client does not exist. */
  async clientSecret(realm: string, clientId: string): Promise<string | null> {
    const clients = await this.json<{ id: string }[]>('GET', `/${encodeURIComponent(realm)}/clients?clientId=${encodeURIComponent(clientId)}`);
    const c = clients[0];
    if (!c) return null;
    const s = await this.json<{ value?: string }>('GET', `/${encodeURIComponent(realm)}/clients/${c.id}/client-secret`);
    return s.value ?? null;
  }

  async identityProviderExists(realm: string, alias: string): Promise<boolean> {
    const res = await this.call('GET', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}`);
    return res.ok;
  }

  async createIdentityProvider(realm: string, idp: KcIdentityProvider): Promise<void> {
    await this.ok('POST', `/${encodeURIComponent(realm)}/identity-provider/instances`, { enabled: true, ...idp }, [409]);
  }

  /**
   * Create a local user if missing, and (T2.02) make sure it is in `u.groups` (top-level groups, created when
   * missing; existing users get missing memberships added, never removed). Returns true when something changed.
   */
  async ensureUser(realm: string, u: KcUser): Promise<boolean> {
    const r = encodeURIComponent(realm);
    let existing = await this.json<{ id: string }[]>('GET', `/${r}/users?exact=true&username=${encodeURIComponent(u.username)}`);
    let changed = false;
    if (!existing.length) {
      await this.ok('POST', `/${r}/users`, {
        username: u.username,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        enabled: true,
        emailVerified: true,
        ...(u.password ? { credentials: [{ type: 'password', value: u.password, temporary: false }] } : {}),
      });
      changed = true;
      existing = await this.json<{ id: string }[]>('GET', `/${r}/users?exact=true&username=${encodeURIComponent(u.username)}`);
    }
    const userId = existing[0]?.id;
    if (!userId || !u.groups?.length) return changed;
    const have = new Set((await this.json<{ name: string }[]>('GET', `/${r}/users/${userId}/groups`)).map((g) => g.name));
    for (const g of u.groups) {
      const name = g.replace(/^\/+/, '');
      if (have.has(name)) continue;
      const groupId = await this.ensureGroup(realm, name);
      await this.ok('PUT', `/${r}/users/${userId}/groups/${groupId}`);
      changed = true;
    }
    return changed;
  }

  /** A top-level group by name, created when missing. Returns its id. */
  async ensureGroup(realm: string, name: string): Promise<string> {
    const r = encodeURIComponent(realm);
    const find = async () =>
      (await this.json<{ id: string; name: string }[]>('GET', `/${r}/groups?search=${encodeURIComponent(name)}&exact=true`)).find((g) => g.name === name)?.id;
    const found = await find();
    if (found) return found;
    await this.ok('POST', `/${r}/groups`, { name }, [409]);
    const id = await find();
    if (!id) throw new Error(`Keycloak group ${name} not found after create`);
    return id;
  }

  // ---- invitations (T5.07) ----

  /** Keycloak user id with this email (exact), if any. */
  async findUserByEmail(realm: string, email: string): Promise<string | null> {
    const users = await this.json<{ id: string; email?: string }[]>('GET', `/${encodeURIComponent(realm)}/users?exact=true&email=${encodeURIComponent(email)}`);
    return users.find((u) => u.email?.toLowerCase() === email.toLowerCase())?.id ?? null;
  }

  /** Create an enabled user that must set a password; returns its id. 409 → KeycloakAdminError(status 409). */
  async createInvitedUser(
    realm: string,
    u: { email: string; firstName?: string; lastName?: string; requiredActions?: string[] },
  ): Promise<string> {
    const r = encodeURIComponent(realm);
    const res = await this.call('POST', `/${r}/users`, {
      username: u.email.toLowerCase(),
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      enabled: true,
      emailVerified: true,
      requiredActions: u.requiredActions ?? ['UPDATE_PASSWORD'],
    });
    if (!res.ok) throw new KeycloakAdminError(`POST /${realm}/users → ${res.status} ${await res.text()}`, res.status);
    const location = res.headers.get('location');
    const id = location?.split('/').pop() ?? (await this.findUserByEmail(realm, u.email));
    if (!id) throw new KeycloakAdminError('Keycloak user not found after create');
    return id;
  }

  /** Set a password. `temporary` makes Keycloak force a change at the next sign-in (UPDATE_PASSWORD). */
  async setPassword(realm: string, userId: string, password: string, temporary: boolean): Promise<void> {
    await this.ok('PUT', `/${encodeURIComponent(realm)}/users/${encodeURIComponent(userId)}/reset-password`, { type: 'password', value: password, temporary });
  }

  async addUserToGroup(realm: string, userId: string, groupName: string): Promise<void> {
    const groupId = await this.ensureGroup(realm, groupName);
    await this.ok('PUT', `/${encodeURIComponent(realm)}/users/${encodeURIComponent(userId)}/groups/${groupId}`);
  }

  /** Send the "set your password" email (realm SMTP). */
  async executeActionsEmail(realm: string, userId: string, actions: string[], lifespanSeconds: number, clientId?: string): Promise<void> {
    const qs = new URLSearchParams({ lifespan: String(lifespanSeconds), ...(clientId ? { client_id: clientId } : {}) });
    await this.ok('PUT', `/${encodeURIComponent(realm)}/users/${encodeURIComponent(userId)}/execute-actions-email?${qs.toString()}`, actions);
  }

  async deleteUser(realm: string, userId: string): Promise<void> {
    await this.ok('DELETE', `/${encodeURIComponent(realm)}/users/${encodeURIComponent(userId)}`, undefined, [404]);
  }

  // ---- Phase 7: sessions, realm attributes, identity providers and their mappers ----

  /** Sign every user of the realm out (suspension, T7.06). */
  async logoutAllSessions(realm: string): Promise<void> {
    await this.ok('POST', `/${encodeURIComponent(realm)}/logout-all`, undefined, [404]);
  }

  /** Partial realm update (displayName, attributes...). */
  async updateRealm(realm: string, patch: Record<string, unknown>): Promise<void> {
    await this.ok('PUT', `/${encodeURIComponent(realm)}`, patch);
  }

  async getRealm(realm: string): Promise<Record<string, unknown>> {
    return this.json<Record<string, unknown>>('GET', `/${encodeURIComponent(realm)}`);
  }

  async getIdentityProvider(realm: string, alias: string): Promise<(KcIdentityProvider & Record<string, unknown>) | null> {
    const res = await this.call('GET', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new KeycloakAdminError(`GET idp ${alias} -> ${res.status}`, res.status);
    return (await res.json()) as KcIdentityProvider & Record<string, unknown>;
  }

  async updateIdentityProvider(realm: string, alias: string, idp: Record<string, unknown>): Promise<void> {
    await this.ok('PUT', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}`, idp);
  }

  async deleteIdentityProvider(realm: string, alias: string): Promise<void> {
    await this.ok('DELETE', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}`, undefined, [404]);
  }

  /** Parse SAML metadata (or an OIDC discovery URL) into an IdP `config` map. */
  async importIdpConfig(realm: string, providerId: 'saml' | 'oidc', fromUrl: string): Promise<Record<string, string>> {
    return this.json<Record<string, string>>('POST', `/${encodeURIComponent(realm)}/identity-provider/import-config`, { providerId, fromUrl });
  }

  async listIdpMappers(realm: string, alias: string): Promise<{ id: string; name: string; identityProviderMapper: string; config: Record<string, string> }[]> {
    return this.json('GET', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}/mappers`);
  }

  async createIdpMapper(realm: string, alias: string, mapper: Record<string, unknown>): Promise<void> {
    await this.ok('POST', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}/mappers`, mapper);
  }

  async deleteIdpMapper(realm: string, alias: string, id: string): Promise<void> {
    await this.ok('DELETE', `/${encodeURIComponent(realm)}/identity-provider/instances/${encodeURIComponent(alias)}/mappers/${encodeURIComponent(id)}`, undefined, [404]);
  }
}
