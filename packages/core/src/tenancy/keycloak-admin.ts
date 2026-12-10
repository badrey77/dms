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
    this.#base = env.KEYCLOAK_INTERNAL_URL.replace(/\/$/, '');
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

  /** Create a local user if missing. Returns true when created. */
  async ensureUser(realm: string, u: KcUser): Promise<boolean> {
    const r = encodeURIComponent(realm);
    const existing = await this.json<{ id: string }[]>('GET', `/${r}/users?exact=true&username=${encodeURIComponent(u.username)}`);
    if (existing.length) return false;
    await this.ok('POST', `/${r}/users`, {
      username: u.username,
      email: u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      enabled: true,
      emailVerified: true,
      ...(u.groups ? { groups: u.groups } : {}),
      ...(u.password ? { credentials: [{ type: 'password', value: u.password, temporary: false }] } : {}),
    });
    return true;
  }
}
