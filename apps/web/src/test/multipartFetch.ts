import { vi } from 'vitest';

const readText = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(blob);
  });

/**
 * jsdom's `FormData` and `File` are not the ones Node's fetch understands, so a multipart request would be sent as "[object FormData]".
 * This wraps `fetch` for the test: a jsdom FormData body is encoded by hand (text files only) with a boundary the MSW handler can parse.
 */
export function stubMultipartFetch() {
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!(init?.body instanceof FormData)) return real(input, init);
    const boundary = `----dms${Math.random().toString(16).slice(2)}`;
    let body = '';
    for (const [name, value] of init.body.entries()) {
      if (typeof value === 'string') body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      else body += `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${value.name}"\r\nContent-Type: ${value.type || 'application/octet-stream'}\r\n\r\n${await readText(value)}\r\n`;
    }
    body += `--${boundary}--\r\n`;
    const headers = new Headers(init.headers);
    headers.set('Content-Type', `multipart/form-data; boundary=${boundary}`);
    return real(input, { ...init, headers, body });
  });
}
