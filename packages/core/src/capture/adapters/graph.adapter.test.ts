import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GraphAdapter, type FetchLike } from './graph.adapter.js';

const fx = (n: string) => readFileSync(new URL(`../fixtures/graph/${n}`, import.meta.url));
const json = (n: string) => new Response(fx(n), { headers: { 'content-type': 'application/json' } });

/** Replays recorded Graph answers; there are no live calls. */
function recorded(calls: string[]): FetchLike {
  return async (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url.replace(/\?.*/, '')}`);
    if (url.includes('/token')) return json('token.json');
    if (url.endsWith('/$value')) return new Response(fx('message.eml'));
    if (url.endsWith('/attachments')) return json('attachments.json');
    if (init?.method === 'PATCH') return new Response('{}');
    return json('messages.json');
  };
}

describe('GraphAdapter (recorded fixtures)', () => {
  it('maps a message to an e-mail with its file attachments (inline and item attachments left out) and marks it read', async () => {
    const calls: string[] = [];
    const mails: { messageId: string; subject: string; attachments: { filename: string; data: Uint8Array }[] }[] = [];
    const adapter = new GraphAdapter(recorded(calls));
    const tally = await adapter.poll({
      source: { id: 's', tenantId: 't', name: 'g', kind: 'graph', config: { kind: 'graph', azureTenantId: 'az', clientId: 'cid', mailbox: 'demo@acme.test', folder: 'inbox', baseUrl: 'https://graph.test/v1.0', tokenUrl: 'https://login.test/token' }, secretRef: null, targetFolderId: 'f', runAsUserId: 'u', pollSeconds: 10 },
      secret: 'shh',
      ingest: { ingestEmail: async (_s: unknown, mail: (typeof mails)[number]) => (mails.push(mail), { status: 'ingested', jobIds: [] }) },
    } as never);
    expect(tally).toMatchObject({ ingested: 1, failed: 0 });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ messageId: '<graph-1@acme.test>', subject: 'Invoice March' });
    expect(mails[0]!.attachments.map((a) => a.filename)).toEqual(['invoice.pdf']);
    expect(Buffer.from(mails[0]!.attachments[0]!.data).toString('latin1')).toContain('%PDF-1.4');
    expect(calls.at(-1)).toBe('PATCH https://graph.test/v1.0/users/demo%40acme.test/messages/AAMk-1');
  });

  it('a refused sign-in is reported as a service problem, nothing else is called', async () => {
    const calls: string[] = [];
    const adapter = new GraphAdapter(async (url) => (calls.push(url), new Response('no', { status: 401 })));
    await expect(
      adapter.poll({ source: { config: { kind: 'graph', azureTenantId: 'az', clientId: 'c', mailbox: 'm', folder: 'inbox' } }, secret: 'x', ingest: {} } as never),
    ).rejects.toThrow(/sign-in failed/);
    expect(calls).toHaveLength(1);
  });
});
