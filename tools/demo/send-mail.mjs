#!/usr/bin/env node
/**
 * `pnpm demo:send-mail` (T10.22): sends one message with two PDF attachments to the demo mailbox (GreenMail, SMTP on
 * 127.0.0.1:3025) with a bare SMTP client, so there is nothing to install. The "Demo mailbox" capture source (IMAP
 * greenmail:3143, user demo / demo) picks it up within a poll.
 *
 *   pnpm demo:send-mail                 one message
 *   pnpm demo:send-mail --subject "..." custom subject
 * Env: DEMO_SMTP_HOST (127.0.0.1), DEMO_SMTP_PORT (3025), DEMO_MAIL_TO (demo@acme.test)
 */
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import net from 'node:net';

const HOST = process.env.DEMO_SMTP_HOST ?? '127.0.0.1';
const PORT = Number(process.env.DEMO_SMTP_PORT ?? 3025);
const TO = process.env.DEMO_MAIL_TO ?? 'demo@acme.test';
const FROM = 'supplier@globex.example';
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const req = createRequire(new URL('../../packages/core/package.json', import.meta.url));
const { PDFDocument, StandardFonts } = req('pdf-lib');
async function pdf(lines) {
  const d = await PDFDocument.create();
  const font = await d.embedFont(StandardFonts.Helvetica);
  const p = d.addPage([420, 300]);
  lines.forEach((t, i) => p.drawText(t, { x: 40, y: 250 - i * 24, size: 14, font }));
  return Buffer.from(await d.save({ useObjectStreams: false }));
}

export async function buildMessage({ subject, run = randomUUID().slice(0, 8) } = {}) {
  const messageId = `<demo-${run}@globex.example>`;
  const att = async (name, lines) => [
    '--dms-b1',
    `Content-Type: application/pdf; name="${name}"`,
    `Content-Disposition: attachment; filename="${name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    ...(await pdf(lines)).toString('base64').match(/.{1,76}/g),
  ];
  const text = [
    `Message-ID: ${messageId}`,
    `From: Globex Supplier <${FROM}>`,
    `To: ${TO}`,
    `Subject: ${subject ?? `Invoice and delivery note ${run}`}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="dms-b1"',
    '',
    '--dms-b1',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Hello, please find our invoice and the delivery note attached.',
    ...(await att(`invoice-${run}.pdf`, [`Invoice INV-2026-${run}`, 'Vendor Globex SARL', 'Total 640.00 EUR'])),
    ...(await att(`delivery-note-${run}.pdf`, [`Delivery note ${run}`, 'Vendor Globex SARL'])),
    '--dms-b1--',
    '',
  ].join('\r\n');
  return { messageId, text };
}

/** Minimal SMTP dialogue: HELO, MAIL FROM, RCPT TO, DATA (dot-stuffed), QUIT. */
export function smtpSend(text) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(PORT, HOST);
    const script = [`HELO demo.local`, `MAIL FROM:<${FROM}>`, `RCPT TO:<${TO}>`, 'DATA', null, 'QUIT'];
    let step = -1;
    let buf = '';
    sock.setTimeout(15_000, () => reject(new Error('SMTP timeout')));
    sock.on('error', (e) => reject(new Error(`SMTP ${HOST}:${PORT}: ${e.message} (is the stack up? GreenMail is in the app profile)`)));
    sock.on('data', (d) => {
      buf += d.toString();
      if (!buf.endsWith('\n')) return;
      const lines = buf.trimEnd().split(/\r?\n/);
      const last = lines[lines.length - 1];
      buf = '';
      if (/^\d{3}-/.test(last)) return; // multi-line reply continues
      const code = Number(last.slice(0, 3));
      if (code >= 400) return reject(new Error(`SMTP refused: ${last}`));
      step += 1;
      const cmd = script[step];
      if (cmd === null) sock.write(text.replace(/^\./gm, '..') + '\r\n.\r\n');
      else if (cmd) sock.write(cmd + '\r\n');
      if (cmd === 'QUIT') sock.end(), resolve();
      if (step >= script.length) resolve();
    });
  });
}

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('send-mail.mjs')) {
  try {
    const { messageId, text } = await buildMessage({ subject: arg('subject') });
    await smtpSend(text);
    console.log(`sent ${messageId} to ${TO} (2 PDF attachments). The "Demo mailbox" source picks it up at its next poll.`);
  } catch (e) {
    console.error(`demo:send-mail failed: ${e.message}`);
    process.exit(1);
  }
}
