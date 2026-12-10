import { Inject, Injectable } from '@nestjs/common';
import { Sealer } from '@dms/auth';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';

/**
 * Secret references stored in platform tables (e.g. `tenant.oidc_client_secret_ref`). Formats:
 *   `enc:<sealed>`  AES-GCM sealed with SECRETS_KEY (dev and single-node setups)
 *   `env:<NAME>`    read from the environment
 * Production adds a vault/KMS-backed scheme without changing callers.
 */
@Injectable()
export class SecretRefs {
  readonly #sealer: Sealer;

  constructor(@Inject(ENV) env: Env) {
    this.#sealer = new Sealer(env.SECRETS_KEY, 'secret-ref');
  }

  toRef(secret: string): string {
    return `enc:${this.#sealer.seal(secret)}`;
  }

  resolve(ref: string): string {
    if (ref.startsWith('enc:')) {
      const v = this.#sealer.open(ref.slice(4));
      if (v === null) throw new Error('Secret reference cannot be decrypted (wrong SECRETS_KEY?)');
      return v;
    }
    if (ref.startsWith('env:')) {
      const v = process.env[ref.slice(4)];
      if (!v) throw new Error(`Secret reference ${ref} is not set`);
      return v;
    }
    throw new Error('Unknown secret reference scheme');
  }
}
