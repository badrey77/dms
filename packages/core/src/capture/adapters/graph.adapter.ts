import { Inject, Injectable, Optional } from '@nestjs/common';
import { AppError } from '../../platform/errors.js';
import type { CapturedEmail } from '../capture-ingest.service.js';
import { parseEmail } from './email-parse.js';
import { emptyTally, type AdapterContext, type CaptureAdapter, type PollTally } from './types.js';

const DEFAULT_BASE = 'https://graph.microsoft.com/v1.0';
const MAX_MESSAGES_PER_POLL = 25;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
export const GRAPH_FETCH = Symbol('GraphFetch');

interface GraphMessage {
  id: string;
  subject?: string;
  internetMessageId?: string;
  hasAttachments?: boolean;
}
interface GraphAttachment {
  '@odata.type'?: string;
  name?: string;
  contentType?: string;
  contentBytes?: string;
  isInline?: boolean;
}

/**
 * Microsoft Graph mailbox (T10.23): unread messages of one mailbox folder, read with the client-credentials flow.
 * Same mapping as IMAP: the message's MIME (`/messages/{id}/$value`) is the `.eml` document, each file attachment its own
 * document linked `attachment_of`; idempotent by Message-ID; the message is marked read afterwards. Tests inject `fetch`
 * and replay recorded JSON, there are no live calls.
 */
@Injectable()
export class GraphAdapter implements CaptureAdapter {
  constructor(@Optional() @Inject(GRAPH_FETCH) private readonly injectedFetch?: FetchLike) {}

  private fetcher: FetchLike = (url, init) => (this.injectedFetch ?? fetch)(url, init);

  async poll({ source, secret, ingest }: AdapterContext): Promise<PollTally> {
    if (source.config.kind !== 'graph') throw new AppError('INTERNAL', 'not a graph source');
    if (!secret) throw new AppError('VALIDATION_FAILED', 'The client secret is not set');
    const c = source.config;
    const base = (c.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
    const token = await this.token(c.tokenUrl ?? `https://login.microsoftonline.com/${encodeURIComponent(c.azureTenantId)}/oauth2/v2.0/token`, c.clientId, secret);
    const mailbox = `${base}/users/${encodeURIComponent(c.mailbox)}`;
    const tally = emptyTally();
    let firstError: unknown;
    const list = await this.json<{ value: GraphMessage[] }>(
      `${mailbox}/mailFolders/${encodeURIComponent(c.folder)}/messages?$filter=${encodeURIComponent('isRead eq false')}&$top=${MAX_MESSAGES_PER_POLL}&$select=id,subject,internetMessageId,hasAttachments`,
      token,
    );
    for (const m of list.value.slice(0, MAX_MESSAGES_PER_POLL)) {
      try {
        const mail = await this.toEmail(mailbox, m, token);
        const res = await ingest.ingestEmail(source, mail);
        if (res.status === 'skipped') tally.skipped++;
        else tally.ingested++;
        await this.send(`${mailbox}/messages/${encodeURIComponent(m.id)}`, token, 'PATCH', JSON.stringify({ isRead: true }));
      } catch (e) {
        tally.failed++;
        firstError ??= e;
      }
    }
    if (firstError) throw Object.assign(firstError instanceof Error ? firstError : new Error(String(firstError)), { tally });
    return tally;
  }

  private async toEmail(mailbox: string, m: GraphMessage, token: string): Promise<CapturedEmail> {
    const raw = new Uint8Array(await (await this.send(`${mailbox}/messages/${encodeURIComponent(m.id)}/$value`, token)).arrayBuffer());
    const parsed = await parseEmail(raw);
    const attachments = m.hasAttachments
      ? (await this.json<{ value: GraphAttachment[] }>(`${mailbox}/messages/${encodeURIComponent(m.id)}/attachments`, token)).value
          .filter((a) => a['@odata.type'] === '#microsoft.graph.fileAttachment' && !a.isInline && a.contentBytes)
          .map((a, i) => ({
            filename: a.name || `attachment-${i + 1}`,
            contentType: a.contentType || 'application/octet-stream',
            data: new Uint8Array(Buffer.from(a.contentBytes!, 'base64')),
          }))
      : [];
    return { messageId: m.internetMessageId?.trim() || parsed.messageId, subject: m.subject ?? parsed.subject, eml: raw, attachments };
  }

  private async token(url: string, clientId: string, secret: string): Promise<string> {
    const res = await this.fetcher(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
    });
    if (!res.ok) throw new AppError('SERVICE_UNAVAILABLE', `Microsoft sign-in failed (${res.status})`);
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new AppError('SERVICE_UNAVAILABLE', 'Microsoft sign-in returned no token');
    return body.access_token;
  }

  private async send(url: string, token: string, method = 'GET', body?: string): Promise<Response> {
    const res = await this.fetcher(url, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body } : {}) });
    if (!res.ok) throw new AppError('SERVICE_UNAVAILABLE', `Microsoft Graph answered ${res.status} for ${method} ${new URL(url).pathname}`);
    return res;
  }

  private async json<T>(url: string, token: string): Promise<T> {
    return (await (await this.send(url, token)).json()) as T;
  }
}
