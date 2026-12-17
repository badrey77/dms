import { connect, type Socket } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

/** Minimal SMTP client (no auth, no TLS: Mailpit in dev, a relay on the private network in production). */
@Injectable()
export class Mailer {
  constructor(@Inject(ENV) private readonly env: Env) {}

  async send(m: MailMessage): Promise<void> {
    const sock = connect({ host: this.env.NOTIFY_SMTP_HOST, port: this.env.NOTIFY_SMTP_PORT });
    sock.setTimeout(10_000, () => sock.destroy(new Error('SMTP timeout')));
    const read = lineReader(sock);
    const cmd = async (line: string | null, ok: number): Promise<void> => {
      if (line !== null) sock.write(`${line}\r\n`);
      const code = await read();
      if (code !== ok) throw new Error(`SMTP ${line ?? 'greeting'} -> ${code}`);
    };
    try {
      await cmd(null, 220);
      await cmd('EHLO dms.localhost', 250);
      const from = /<([^>]+)>/.exec(this.env.NOTIFY_FROM)?.[1] ?? this.env.NOTIFY_FROM;
      await cmd(`MAIL FROM:<${from}>`, 250);
      await cmd(`RCPT TO:<${m.to}>`, 250);
      await cmd('DATA', 354);
      const boundary = `dms-${Date.now().toString(36)}`;
      const body = m.html
        ? [
            `Content-Type: multipart/alternative; boundary="${boundary}"`,
            '',
            `--${boundary}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            m.text,
            `--${boundary}`,
            'Content-Type: text/html; charset=utf-8',
            '',
            m.html,
            `--${boundary}--`,
          ].join('\r\n')
        : ['Content-Type: text/plain; charset=utf-8', '', m.text].join('\r\n');
      const message = [
        `From: ${this.env.NOTIFY_FROM}`,
        `To: ${m.to}`,
        `Subject: =?UTF-8?B?${Buffer.from(m.subject).toString('base64')}?=`,
        'MIME-Version: 1.0',
        `Date: ${new Date().toUTCString()}`,
        body,
      ].join('\r\n');
      await cmd(`${message.replace(/^\./gm, '..')}\r\n.`, 250);
      await cmd('QUIT', 221).catch(() => undefined);
    } finally {
      sock.destroy();
    }
  }
}

/** Reads one (possibly multi-line) SMTP reply and returns its numeric code. */
function lineReader(sock: Socket): () => Promise<number> {
  let buf = '';
  const waiters: ((code: number) => void)[] = [];
  const failers: ((e: Error) => void)[] = [];
  const flush = (): void => {
    for (;;) {
      const lines = buf.split('\r\n');
      const idx = lines.findIndex((l) => /^\d{3} /.test(l));
      if (idx < 0 || !waiters.length) return;
      const consumed = lines.slice(0, idx + 1).join('\r\n') + '\r\n';
      buf = buf.slice(consumed.length);
      failers.shift();
      waiters.shift()!(Number(lines[idx]!.slice(0, 3)));
    }
  };
  sock.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    flush();
  });
  const fail = (e: Error): void => {
    while (failers.length) {
      waiters.shift();
      failers.shift()!(e);
    }
  };
  sock.on('error', fail);
  sock.on('close', () => fail(new Error('SMTP connection closed')));
  return () =>
    new Promise<number>((resolve, reject) => {
      waiters.push(resolve);
      failers.push(reject);
      flush();
    });
}
