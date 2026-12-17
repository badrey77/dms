/**
 * `.eml` (RFC 5322 / MIME) to one HTML page for the PDF rendition (T8.22): header block (From, To, Cc, Date,
 * Subject), then the body: the `text/html` part when there is one (scripts, event handlers and remote resources
 * stripped), else the `text/plain` part escaped. Attachments are listed by name only (Phase 10 turns them into
 * linked documents). No dependency: a small tolerant parser for the common shapes (multipart/alternative and
 * mixed, quoted-printable, base64, utf-8/latin1/windows-1252).
 */

interface Part {
  headers: Map<string, string>;
  body: Buffer;
}

const HEADERS_SHOWN = ['from', 'to', 'cc', 'date', 'subject'] as const;

export function emlToHtml(raw: Uint8Array): string {
  const root = parseEntity(Buffer.from(raw));
  const parts = flatten(root);
  const html = parts.find((p) => typeOf(p) === 'text/html' && !isAttachment(p));
  const plain = parts.find((p) => typeOf(p) === 'text/plain' && !isAttachment(p));
  const attachments = parts.filter((p) => isAttachment(p)).map((p) => attachmentName(p));
  const head = HEADERS_SHOWN.filter((h) => root.headers.has(h))
    .map((h) => `<tr><th>${cap(h)}</th><td>${esc(decodeWords(root.headers.get(h)!))}</td></tr>`)
    .join('');
  const body = html
    ? sanitize(decodeBody(html))
    : `<pre style="white-space:pre-wrap;font-family:inherit">${esc(plain ? decodeBody(plain) : '')}</pre>`;
  const files = attachments.length
    ? `<p class="att"><b>Attachments:</b> ${attachments.map(esc).join(', ')}</p>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:Arial,Helvetica,sans-serif;font-size:12px;margin:24px}
table.h{border-bottom:1px solid #999;margin-bottom:16px;padding-bottom:8px;width:100%}
th{text-align:left;width:70px;color:#555;vertical-align:top}.att{color:#555}
</style></head><body><table class="h">${head}</table>${body}${files}</body></html>`;
}

function parseEntity(buf: Buffer): Part {
  const split = buf.indexOf('\r\n\r\n') >= 0 ? buf.indexOf('\r\n\r\n') : buf.indexOf('\n\n');
  const sepLen = buf.indexOf('\r\n\r\n') >= 0 ? 4 : 2;
  const headText = (split < 0 ? buf : buf.subarray(0, split)).toString('latin1');
  const body = split < 0 ? Buffer.alloc(0) : buf.subarray(split + sepLen);
  const headers = new Map<string, string>();
  for (const line of headText.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) headers.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return { headers, body };
}

function typeOf(p: Part): string {
  return (p.headers.get('content-type') ?? 'text/plain').split(';')[0]!.trim().toLowerCase();
}

function param(header: string | undefined, name: string): string | undefined {
  const m = new RegExp(`${name}\\*?=\\s*(?:"([^"]*)"|([^;\\s]*))`, 'i').exec(header ?? '');
  return m ? (m[1] ?? m[2]) : undefined;
}

function flatten(p: Part, depth = 0): Part[] {
  const type = typeOf(p);
  if (type.startsWith('multipart/') && depth < 6) {
    const boundary = param(p.headers.get('content-type'), 'boundary');
    if (!boundary) return [p];
    const text = p.body.toString('latin1');
    const marker = `--${boundary}`;
    const chunks = text.split(marker).slice(1);
    const out: Part[] = [];
    for (const chunk of chunks) {
      if (chunk.startsWith('--')) break;
      const trimmed = chunk.replace(/^\r?\n/, '');
      out.push(...flatten(parseEntity(Buffer.from(trimmed, 'latin1')), depth + 1));
    }
    return out;
  }
  if (type === 'message/rfc822') return [p];
  return [p];
}

function isAttachment(p: Part): boolean {
  const disp = p.headers.get('content-disposition') ?? '';
  return /^attachment/i.test(disp) || (!!param(p.headers.get('content-type'), 'name') && typeOf(p) !== 'text/plain' && typeOf(p) !== 'text/html');
}

function attachmentName(p: Part): string {
  return decodeWords(
    param(p.headers.get('content-disposition'), 'filename') ?? param(p.headers.get('content-type'), 'name') ?? 'attachment',
  );
}

function decodeBody(p: Part): string {
  const enc = (p.headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  let bytes: Buffer;
  if (enc === 'base64') bytes = Buffer.from(p.body.toString('latin1').replace(/\s+/g, ''), 'base64');
  else if (enc === 'quoted-printable') bytes = qp(p.body.toString('latin1'));
  else bytes = p.body;
  const charset = (param(p.headers.get('content-type'), 'charset') ?? 'utf-8').toLowerCase();
  try {
    return new TextDecoder(charset === 'us-ascii' ? 'utf-8' : charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function qp(s: string): Buffer {
  const out: number[] = [];
  const t = s.replace(/=\r?\n/g, '');
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(t.slice(i + 1, i + 3))) {
      out.push(parseInt(t.slice(i + 1, i + 3), 16));
      i += 2;
    } else out.push(t.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

/** RFC 2047 encoded words (`=?utf-8?B?...?=`, `=?utf-8?Q?...?=`) in header values. */
function decodeWords(v: string): string {
  return v.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, charset: string, enc: string, text: string) => {
    const bytes =
      enc.toLowerCase() === 'b' ? Buffer.from(text, 'base64') : qp(text.replace(/_/g, ' '));
    try {
      return new TextDecoder(charset.toLowerCase()).decode(bytes);
    } catch {
      return bytes.toString('utf8');
    }
  });
}

/** Mail HTML is untrusted: no scripts, handlers, frames, forms, remote stylesheets/images (the converter has no network anyway). */
function sanitize(html: string): string {
  return html
    .replace(/<(script|iframe|object|form|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|iframe|object|embed|form|link|meta|base)\b[^>]*>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(src|href)\s*=\s*("\s*(?:https?:|\/\/)[^"]*"|'\s*(?:https?:|\/\/)[^']*')/gi, '$1="#"')
    .replace(/<\/?(html|head|body)\b[^>]*>/gi, '');
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);
