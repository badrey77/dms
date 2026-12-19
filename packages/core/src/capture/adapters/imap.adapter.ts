import { Injectable } from '@nestjs/common';
import { ImapFlow } from 'imapflow';
import { AppError } from '../../platform/errors.js';
import { parseEmail } from './email-parse.js';
import { emptyTally, type AdapterContext, type CaptureAdapter, type PollTally } from './types.js';

/** At most this many unseen messages per poll (the rest wait for the next one). */
const MAX_MESSAGES_PER_POLL = 25;

/**
 * IMAP mailbox (T10.22): unseen messages of `config.mailbox`. Each message is ingested (idempotent by Message-ID through
 * `capture_seen`) and then flagged `\Seen`, so a crash between the two re-reads the message and skips it as seen.
 */
@Injectable()
export class ImapAdapter implements CaptureAdapter {
  async poll({ source, secret, ingest }: AdapterContext): Promise<PollTally> {
    if (source.config.kind !== 'imap') throw new AppError('INTERNAL', 'not an imap source');
    if (!secret) throw new AppError('VALIDATION_FAILED', 'The mailbox password is not set');
    const c = source.config;
    const client = new ImapFlow({
      host: c.host,
      port: c.port,
      secure: c.secure,
      auth: { user: c.username, pass: secret },
      logger: false,
      socketTimeout: 60_000,
      ...(c.secure ? {} : { doSTARTTLS: false }),
    });
    client.on('error', () => undefined);
    const tally = emptyTally();
    let firstError: unknown;
    try {
      await client.connect();
    } catch (e) {
      throw new AppError('SERVICE_UNAVAILABLE', `Cannot sign in to ${c.host}:${c.port}: ${(e as Error).message}`);
    }
    try {
      const lock = await client.getMailboxLock(c.mailbox);
      try {
        const uids = ((await client.search({ seen: false }, { uid: true })) || []).slice(0, MAX_MESSAGES_PER_POLL);
        for (const uid of uids) {
          try {
            const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!msg || !msg.source) continue;
            const mail = await parseEmail(msg.source);
            const res = await ingest.ingestEmail(source, mail);
            if (res.status === 'skipped') tally.skipped++;
            else tally.ingested++;
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          } catch (e) {
            tally.failed++;
            firstError ??= e;
          }
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
    if (firstError) throw Object.assign(firstError instanceof Error ? firstError : new Error(String(firstError)), { tally });
    return tally;
  }
}
