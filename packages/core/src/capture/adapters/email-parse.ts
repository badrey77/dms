import { createHash } from 'node:crypto';
import { simpleParser } from 'mailparser';
import type { CapturedEmail } from '../capture-ingest.service.js';

/**
 * Raw MIME to what the capture pipeline needs: Message-ID (a hash of the bytes when the message has none), subject, and the
 * real attachments. Inline images of the HTML body (`Content-ID` referenced from the body) are not attachments: they stay
 * inside the `.eml`.
 */
export async function parseEmail(raw: Uint8Array): Promise<CapturedEmail> {
  const parsed = await simpleParser(Buffer.from(raw));
  const messageId = parsed.messageId?.trim() || `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  const attachments = parsed.attachments
    .filter((a) => !(a.related === true || (a.contentDisposition === 'inline' && a.cid)))
    .map((a, i) => ({
      filename: a.filename || `attachment-${i + 1}`,
      contentType: a.contentType || 'application/octet-stream',
      data: new Uint8Array(a.content),
    }));
  return { messageId, subject: parsed.subject ?? '', eml: raw, attachments };
}
