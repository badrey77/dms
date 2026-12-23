import { Socket, connect } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';

export interface ScanVerdict {
  infected: boolean;
  /** Signature name on a hit, e.g. `Eicar-Test-Signature`. */
  signature?: string;
}

/** Malware scanner port (`scan` stage). */
export interface MalwareScanner {
  /** Engine + signature DB version, e.g. `ClamAV 1.5.1/27850/...`. Stored on `file_blob.scan_engine_version`. */
  version(): Promise<string>;
  /** Scans a byte stream (consumed once). */
  scan(chunks: AsyncIterable<Uint8Array>): Promise<ScanVerdict>;
}

/** The stream was larger than clamd's StreamMaxLength: fail closed (never treat it as clean). */
export class ScanLimitError extends Error {
  override name = 'ScanLimitError';
}

/** clamd unreachable or protocol error: retryable. */
export class ScannerUnavailableError extends Error {
  override name = 'ScannerUnavailableError';
}

/** Engine version recorded on blobs promoted while scanning is off (`MALWARE_SCAN=off`). */
export const SCAN_DISABLED_ENGINE = 'disabled';

/** `MALWARE_SCAN=off`: reads the stream (the stage hashes it on the way) and reports it clean. */
export class DisabledScanner implements MalwareScanner {
  async version(): Promise<string> {
    return SCAN_DISABLED_ENGINE;
  }

  async scan(chunks: AsyncIterable<Uint8Array>): Promise<ScanVerdict> {
    for await (const _ of chunks) {
      // drain
    }
    return { infected: false };
  }
}

const MAX_CHUNK = 64 * 1024;

/**
 * clamd client over TCP using the `zINSTREAM` command (null-terminated replies): each chunk is sent as a
 * 4-byte big-endian length followed by the bytes, a zero length ends the stream.
 */
@Injectable()
export class ClamAvScanner implements MalwareScanner {
  private cachedVersion: { value: string; at: number } | undefined;

  constructor(
    @Inject(ENV)
    private readonly env: Pick<Env, 'CLAMAV_HOST' | 'CLAMAV_PORT' | 'CLAMAV_TIMEOUT_MS'>,
  ) {}

  async version(): Promise<string> {
    // The signature DB updates a few times a day; one lookup per minute is plenty.
    if (this.cachedVersion && Date.now() - this.cachedVersion.at < 60_000)
      return this.cachedVersion.value;
    const socket = await this.open();
    try {
      const reply = await this.exchange(socket, async () => {
        socket.write('zVERSION\0');
      });
      const value = reply.trim();
      this.cachedVersion = { value, at: Date.now() };
      return value;
    } finally {
      socket.destroy();
    }
  }

  async scan(chunks: AsyncIterable<Uint8Array>): Promise<ScanVerdict> {
    const socket = await this.open();
    try {
      const reply = await this.exchange(socket, async () => {
        await write(socket, Buffer.from('zINSTREAM\0'));
        for await (const chunk of chunks) {
          for (let off = 0; off < chunk.byteLength; off += MAX_CHUNK) {
            if (socket.destroyed) return; // clamd answered early (size limit); the reply says why
            const part = chunk.subarray(off, Math.min(off + MAX_CHUNK, chunk.byteLength));
            const len = Buffer.alloc(4);
            len.writeUInt32BE(part.byteLength);
            await write(socket, len);
            await write(socket, part);
          }
        }
        await write(socket, Buffer.alloc(4));
      });
      return parseReply(reply);
    } finally {
      socket.destroy();
    }
  }

  private open(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.env.CLAMAV_HOST, port: this.env.CLAMAV_PORT });
      socket.setTimeout(this.env.CLAMAV_TIMEOUT_MS);
      socket.once('connect', () => resolve(socket));
      socket.once('error', (e) =>
        reject(
          new ScannerUnavailableError(
            `clamd ${this.env.CLAMAV_HOST}:${this.env.CLAMAV_PORT}: ${e.message}`,
          ),
        ),
      );
      socket.once('timeout', () => {
        socket.destroy();
        reject(new ScannerUnavailableError('clamd connect timeout'));
      });
    });
  }

  /** Sends via `send`, collects the reply up to the terminating NUL (or close). */
  private exchange(socket: Socket, send: () => Promise<void>): Promise<string> {
    return new Promise((resolve, reject) => {
      const parts: Buffer[] = [];
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(Buffer.concat(parts).toString('utf8').replace(/\0+$/, ''));
      };
      socket.on('data', (d: Buffer) => {
        parts.push(d);
        if (d.includes(0)) done();
      });
      socket.once('end', () => done());
      socket.once('close', () => done());
      socket.once('timeout', () => done(new ScannerUnavailableError('clamd timeout')));
      socket.once('error', (e) =>
        parts.length ? done() : done(new ScannerUnavailableError(`clamd: ${e.message}`)),
      );
      send().catch((e: Error) =>
        parts.length ? undefined : done(new ScannerUnavailableError(`clamd write: ${e.message}`)),
      );
    });
  }
}

function write(socket: Socket, data: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    socket.write(data, (err) => (err ? reject(err) : resolve()));
  });
}

/** `stream: OK`, `stream: <Signature> FOUND`, `INSTREAM size limit exceeded. ERROR`, `<msg> ERROR`. */
export function parseReply(reply: string): ScanVerdict {
  const r = reply.trim();
  if (/^stream: OK$/.test(r)) return { infected: false };
  const found = /^stream: (.+) FOUND$/.exec(r);
  if (found) return { infected: true, signature: found[1]! };
  if (/size limit exceeded/i.test(r)) throw new ScanLimitError(r);
  throw new ScannerUnavailableError(`unexpected clamd reply: ${r || '(empty)'}`);
}
