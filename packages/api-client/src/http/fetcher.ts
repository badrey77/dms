/**
 * Orval mutator: every generated call goes through `apiFetch`.
 * - Relative, same-origin URLs only (one build serves every tenant subdomain, D-35).
 * - Cookies are sent (`credentials: 'same-origin'`); no tokens in JS (BFF, D-08).
 * - Mutations carry `X-CSRF-Token` = cookie `dms_csrf` (double-submit).
 * - Non-2xx responses throw `ApiError` with the parsed problem+json body.
 */

export const CSRF_COOKIE = 'dms_csrf';
export const CSRF_HEADER = 'X-CSRF-Token';

/** RFC 9457 problem details with the DMS stable `code`. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance?: string;
  [extra: string]: unknown;
}

export class ApiError extends Error {
  readonly status: number;
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails) {
    super(problem.detail ?? problem.title);
    this.name = 'ApiError';
    this.status = problem.status;
    this.problem = problem;
  }

  get code(): string {
    return this.problem.code;
  }
}

/** Thrown when the request never reached the server (offline, DNS, CORS, abort excluded). */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('Network request failed', { cause });
    this.name = 'NetworkError';
  }
}

/** Narrows to ApiError. With `code`, only checks the code (no narrowing, so later checks still see ApiError). */
export function isApiError(e: unknown): e is ApiError;
export function isApiError(e: unknown, code: string): boolean;
export function isApiError(e: unknown, code?: string): boolean {
  return e instanceof ApiError && (code === undefined || e.code === code);
}

let bearerProvider: (() => string | null | undefined) | undefined;

/**
 * Bearer token source for SPAs that sign in themselves (the platform console, realm `platform`): the tenant web app
 * keeps using the BFF cookie session and never sets this.
 */
export function setBearerTokenProvider(provider: (() => string | null | undefined) | undefined): void {
  bearerProvider = provider;
}

export function readCookie(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  for (const part of document.cookie.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/** Resolves a relative API path against the current origin (keeps it same-origin; also works in jsdom/node tests). */
export function resolveUrl(path: string): URL {
  const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
  const url = new URL(path, base);
  if (typeof window !== 'undefined' && url.origin !== window.location.origin) {
    throw new Error(`Refusing cross-origin API call to ${url.origin}`);
  }
  return url;
}

export interface RequestConfig {
  url: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head';
  params?: Record<string, unknown>;
  data?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  responseType?: string;
}

async function toProblem(res: Response): Promise<ProblemDetails> {
  const fallback: ProblemDetails = {
    type: 'about:blank',
    title: res.statusText || 'Request failed',
    status: res.status,
    code: res.status === 401 ? 'UNAUTHENTICATED' : `HTTP_${res.status}`,
  };
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('json')) return fallback;
  try {
    const body = (await res.json()) as Partial<ProblemDetails>;
    return { ...fallback, ...body, status: body.status ?? res.status };
  } catch {
    return fallback;
  }
}

/** Like `apiFetch`, but also returns the response headers (e.g. `ETag` for If-Match, `Location` after a 202). */
export async function apiFetchWithHeaders<T>(config: RequestConfig, options?: RequestInit): Promise<{ data: T; headers: Headers }> {
  let headers: Headers = new Headers();
  const data = await apiFetch<T>(config, options, (res) => {
    headers = res.headers;
  });
  return { data, headers };
}

export async function apiFetch<T>(config: RequestConfig, options?: RequestInit, onResponse?: (res: Response) => void): Promise<T> {
  const url = resolveUrl(config.url);
  for (const [key, value] of Object.entries(config.params ?? {})) {
    if (value === undefined || value === null) continue;
    url.searchParams.append(key, String(value));
  }

  const method = config.method.toUpperCase();
  const headers = new Headers(options?.headers);
  headers.set('Accept', 'application/json, application/problem+json');
  for (const [k, v] of Object.entries(config.headers ?? {})) headers.set(k, v);

  let body: BodyInit | undefined;
  if (config.data !== undefined) {
    if (config.data instanceof FormData || config.data instanceof Blob) {
      body = config.data;
      // The browser adds `multipart/form-data; boundary=...` itself; the generated `multipart/form-data` header has no boundary.
      if (config.data instanceof FormData) headers.delete('Content-Type');
    } else {
      body = JSON.stringify(config.data);
      headers.set('Content-Type', 'application/json');
    }
  }

  const bearer = bearerProvider?.();
  if (bearer) headers.set('Authorization', `Bearer ${bearer}`);

  if (method !== 'GET' && method !== 'HEAD' && !bearer) {
    // Production (COOKIE_SECURE) names it `__Host-dms_csrf`; dev and mocks use plain `dms_csrf`.
    const csrf = readCookie(`__Host-${CSRF_COOKIE}`) ?? readCookie(CSRF_COOKIE);
    if (csrf) headers.set(CSRF_HEADER, csrf);
  }

  let res: Response;
  try {
    res = await fetch(url, {
      ...options,
      method,
      headers,
      body,
      signal: config.signal ?? options?.signal,
      credentials: 'same-origin',
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new NetworkError(e);
  }

  if (!res.ok) throw new ApiError(await toProblem(res));
  onResponse?.(res);
  if (res.status === 204 || res.headers.get('content-length') === '0') return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('json')) return (await res.json()) as T;
  // Binary bodies (PDF certificates, file content) are returned as a Blob: reading them as text would corrupt them.
  if (type && !type.startsWith('text/') && !type.includes('xml')) return (await res.blob()) as T;
  return (await res.text()) as T;
}

export default apiFetch;

/** Orval error type hook: generated hooks type their `error` as `ErrorType<Problem>`. */
export type ErrorType<_E> = ApiError | NetworkError;
/** Orval body type hook. */
export type BodyType<B> = B;
