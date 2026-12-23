import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket, createServer as createTlsServer } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '@dms/config';
import { Mailer } from './mailer.js';

/** A tiny scripted SMTP server: records the commands, answers STARTTLS by upgrading with the test certificate. */
function smtpServer(tls: { key: Buffer; cert: Buffer }, implicitTls: boolean): { server: Server; log: string[] } {
  const log: string[] = [];
  const serve = (s: Socket): void => {
    let buf = '';
    let inData = false;
    const onData = (c: Buffer): void => {
      buf += c.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            s.write('250 queued\r\n');
          }
          continue;
        }
        log.push(`${s instanceof TLSSocket ? 'tls' : 'plain'}:${line}`);
        if (line.startsWith('EHLO')) s.write('250-hello\r\n250 AUTH PLAIN\r\n');
        else if (line === 'STARTTLS') {
          s.write('220 go ahead\r\n');
          s.removeListener('data', onData);
          const t = new TLSSocket(s, { isServer: true, key: tls.key, cert: tls.cert });
          serveUpgraded(t);
          return;
        } else if (line.startsWith('AUTH PLAIN')) s.write('235 ok\r\n');
        else if (line === 'DATA') {
          inData = true;
          s.write('354 go\r\n');
        } else if (line === 'QUIT') s.end('221 bye\r\n');
        else s.write('250 ok\r\n');
      }
    };
    s.on('data', onData);
    s.on('error', () => undefined);
  };
  const serveUpgraded = (t: TLSSocket): void => serve(t);
  const server = implicitTls
    ? createTlsServer({ key: tls.key, cert: tls.cert }, (s) => {
        serve(s);
        s.write('220 ready\r\n');
      })
    : createServer((s) => {
        serve(s);
        s.write('220 ready\r\n');
      });
  return { server, log };
}

let hasOpenssl = true;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  hasOpenssl = false;
}

describe.skipIf(!hasOpenssl)('Mailer TLS and AUTH (devMS)', () => {
  let dir: string;
  let creds: { key: Buffer; cert: Buffer };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'mailer-'));
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
        '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')],
      { stdio: 'ignore' },
    );
    creds = { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const run = async (security: 'none' | 'starttls' | 'ssl', user?: string): Promise<string[]> => {
    const { server, log } = smtpServer(creds, security === 'ssl');
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const env = {
      NOTIFY_SMTP_HOST: 'localhost',
      NOTIFY_SMTP_PORT: port,
      NOTIFY_SMTP_SECURITY: security,
      NOTIFY_SMTP_USER: user,
      NOTIFY_SMTP_PASSWORD: 'p@ss',
      NOTIFY_FROM: 'DMS <no-reply@example.com>',
    } as unknown as Env;
    // The self-signed test certificate: trust it for this connection only.
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      await new Mailer(env).send({ to: 'a@example.com', subject: 'Hi', text: 'Body' });
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
      server.close();
    }
    return log;
  };

  it('upgrades with STARTTLS, then authenticates and sends over TLS', async () => {
    const log = await run('starttls', 'user');
    expect(log.slice(0, 3)).toEqual(['plain:EHLO dms.localhost', 'plain:STARTTLS', 'tls:EHLO dms.localhost']);
    expect(log).toContain(`tls:AUTH PLAIN ${Buffer.from('\0user\0p@ss').toString('base64')}`);
    expect(log).toContain('tls:MAIL FROM:<no-reply@example.com>');
    expect(log.some((l) => l.startsWith('plain:MAIL') || l.startsWith('plain:AUTH'))).toBe(false);
  });

  it('speaks implicit TLS (smtps)', async () => {
    const log = await run('ssl', 'user');
    expect(log[0]).toBe('tls:EHLO dms.localhost');
    expect(log).toContain('tls:RCPT TO:<a@example.com>');
  });

  it('never sends credentials over a plain connection', async () => {
    await expect(run('none', 'user')).rejects.toThrow(/without TLS/);
  });

  it('still sends through a plain relay without credentials', async () => {
    const log = await run('none');
    expect(log).toContain('plain:DATA');
  });
});
