import type { CookieOptions } from 'express';

/**
 * BFF cookies (D-08, D-35). Host-only (no Domain attribute), so every tenant subdomain has its own session.
 * With COOKIE_SECURE the `__Host-` prefix is used (requires Secure, Path=/ and no Domain).
 */
export class AuthCookies {
  readonly session: string;
  readonly csrf: string;
  readonly login: string;

  constructor(private readonly secure: boolean) {
    const p = secure ? '__Host-' : '';
    this.session = `${p}dms_sid`;
    this.csrf = `${p}dms_csrf`;
    this.login = `${p}dms_login`;
  }

  sessionOptions(maxAgeMs: number): CookieOptions {
    return { httpOnly: true, secure: this.secure, sameSite: 'lax', path: '/', maxAge: maxAgeMs };
  }

  /** Readable by the SPA, which echoes it in X-CSRF-Token. */
  csrfOptions(maxAgeMs: number): CookieOptions {
    return { httpOnly: false, secure: this.secure, sameSite: 'lax', path: '/', maxAge: maxAgeMs };
  }

  /** Sealed login state between /auth/login and /auth/callback (10 min). */
  loginOptions(): CookieOptions {
    return { httpOnly: true, secure: this.secure, sameSite: 'lax', path: '/', maxAge: 10 * 60_000 };
  }

  clearOptions(): CookieOptions {
    return { httpOnly: true, secure: this.secure, sameSite: 'lax', path: '/' };
  }
}

/** Only same-origin absolute paths are allowed as returnTo (no open redirects). */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  if (/[\r\n]/.test(value)) return '/';
  return value.length > 2048 ? '/' : value;
}
