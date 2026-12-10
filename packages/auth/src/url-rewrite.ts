/**
 * Keycloak runs with a browser-facing hostname (issuer `http://auth.localhost:8180/...`) while this process
 * reaches it on another base (`http://keycloak:8080` in compose, `http://localhost:8180` on the host).
 * Server-side calls rewrite the public base to the internal base; issuers and browser redirects keep the
 * public URL (D-35).
 */
export interface UrlRewrite {
  from: string;
  to: string;
}

export function rewriteUrl(url: string, rewrite?: UrlRewrite): string {
  if (!rewrite || rewrite.from === rewrite.to) return url;
  const from = rewrite.from.replace(/\/$/, '');
  return url === from || url.startsWith(`${from}/`) ? rewrite.to.replace(/\/$/, '') + url.slice(from.length) : url;
}

/** A fetch that applies {@link rewriteUrl} to every request URL. */
export function rewritingFetch(rewrite?: UrlRewrite, base: typeof fetch = fetch) {
  return (input: string | URL, init?: RequestInit): Promise<Response> => base(rewriteUrl(String(input), rewrite), init);
}
