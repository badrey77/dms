import { createServer, type Server } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { PROFILE_STAGES } from '@dms/contracts';
import { BlobNotFoundError } from '@dms/storage';
import { ImagingError } from '../content/imaging.client.js';
import { AppError } from '../platform/errors.js';
import { ClamAvScanner, ScanLimitError, parseReply } from './clamav.js';
import { StageError, classifyError } from './errors.js';
import { nextStage } from './orchestrator.js';
import { MAX_IMAGE_PIXELS, sniff } from './sniff.js';

const CORPUS = new URL('../../../../services/imaging/tests/corpus/', import.meta.url);
const fixture = (n: string) => new Uint8Array(readFileSync(new URL(n, CORPUS)));

describe('sniff (magic bytes, Phase 1 allowlist)', () => {
  it.each([
    ['invoice-3p.pdf', 'application/pdf'],
    ['scan.png', 'image/png'],
    ['photo.jpg', 'image/jpeg'],
    ['multipage.tif', 'image/tiff'],
  ])('%s → %s', (name, mime) => {
    expect(sniff(fixture(name))).toMatchObject({ ok: true, mime });
  });

  it('reads PNG and JPEG dimensions from the header', () => {
    const png = sniff(fixture('scan.png'));
    const jpg = sniff(fixture('photo.jpg'));
    expect(png.ok && png.width! > 0 && png.height! > 0).toBe(true);
    expect(jpg.ok && jpg.width! > 0 && jpg.height! > 0).toBe(true);
  });

  it('refuses a pixel bomb before decoding', () => {
    expect(sniff(fixture('pixel-bomb.png'))).toMatchObject({
      ok: false,
      reason: 'too_many_pixels',
      detected: 'image/png',
    });
    expect(MAX_IMAGE_PIXELS).toBe(178_956_970);
  });

  it.each([
    ['zip', fixture('zip-bomb.zip'), 'application/zip'],
    ['exe', new Uint8Array([0x4d, 0x5a, 0x90, 0]), 'application/x-msdownload'],
    ['gif', new TextEncoder().encode('GIF89a....'), 'image/gif'],
    ['text', new TextEncoder().encode('hello'), 'application/octet-stream'],
    [
      'pdf after junk (polyglot)',
      new TextEncoder().encode('junk\n%PDF-1.7\n'),
      'application/pdf (offset header)',
    ],
  ])('rejects %s', (_n, bytes, detected) => {
    expect(sniff(bytes)).toEqual({ ok: false, reason: 'unsupported', detected });
  });
});

describe('ClamAV client', () => {
  it('parses clamd replies', () => {
    expect(parseReply('stream: OK')).toEqual({ infected: false });
    expect(parseReply('stream: Eicar-Test-Signature FOUND')).toEqual({
      infected: true,
      signature: 'Eicar-Test-Signature',
    });
    expect(() => parseReply('INSTREAM size limit exceeded. ERROR')).toThrow(ScanLimitError);
    expect(() => parseReply('')).toThrow(/unexpected clamd reply/);
  });

  let server: Server | undefined;
  afterEach(() => server?.close());

  /** A tiny fake clamd that decodes the INSTREAM framing and flags a marker. */
  async function fakeClamd(): Promise<number> {
    server = createServer((sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (buf.toString('latin1').startsWith('zVERSION\0')) {
          sock.end('ClamAV 1.5.1/27850/Fake\0');
          return;
        }
        const head = 'zINSTREAM\0';
        if (!buf.toString('latin1').startsWith(head)) return;
        let off = head.length;
        const body: Buffer[] = [];
        while (off + 4 <= buf.length) {
          const len = buf.readUInt32BE(off);
          if (len === 0) {
            const all = Buffer.concat(body).toString('latin1');
            sock.end(all.includes('MALWARE') ? 'stream: Fake-Sig FOUND\0' : 'stream: OK\0');
            return;
          }
          if (off + 4 + len > buf.length) return;
          body.push(buf.subarray(off + 4, off + 4 + len));
          off += 4 + len;
        }
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return (server!.address() as { port: number }).port;
  }

  async function* chunks(...parts: string[]) {
    for (const p of parts) yield Buffer.from(p);
  }

  it('speaks zINSTREAM and zVERSION', async () => {
    const port = await fakeClamd();
    const scanner = new ClamAvScanner({
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: port,
      CLAMAV_TIMEOUT_MS: 5000,
    });
    expect(await scanner.version()).toBe('ClamAV 1.5.1/27850/Fake');
    expect(await scanner.scan(chunks('clean ', 'bytes'))).toEqual({ infected: false });
    expect(await scanner.scan(chunks('x'.repeat(200_000), 'MAL', 'WARE'))).toEqual({
      infected: true,
      signature: 'Fake-Sig',
    });
  });

  it('an unreachable clamd is a retryable error', async () => {
    const scanner = new ClamAvScanner({
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: 1,
      CLAMAV_TIMEOUT_MS: 2000,
    });
    await expect(scanner.scan(chunks('x'))).rejects.toThrow(/clamd/);
  });
});

describe('error classification', () => {
  it.each([
    [new ImagingError(503, 'STORAGE_UNAVAILABLE', 'x'), 'INTERNAL', true],
    [new ImagingError(504, 'TIMEOUT', 'x'), 'INTERNAL', true],
    [new ImagingError(415, 'UNSUPPORTED_TYPE', 'x'), 'UNSUPPORTED_TYPE', false],
    [new ImagingError(422, 'LIMIT_EXCEEDED', 'x'), 'FILE_TOO_LARGE', false],
    [new ImagingError(422, 'CORRUPT_FILE', 'x'), 'CORRUPT_FILE', false],
    [new AppError('DOCUMENT_LOCKED'), 'DOCUMENT_LOCKED', false],
    [new AppError('ACL_DENIED'), 'TARGET_NOT_FOUND', false],
    [new BlobNotFoundError({ bucket: 'b', key: 'k' }), 'UPLOAD_NOT_FOUND', false],
    [new Error('ECONNRESET'), 'INTERNAL', true],
  ])('%s → %s (retryable %s)', (e, code, retryable) => {
    expect(classifyError(e)).toMatchObject({ code, retryable });
  });

  it('keeps a StageError as is', () => {
    const e = new StageError('MALWARE', 'x');
    expect(classifyError(e)).toBe(e);
  });
});

describe('profile chaining (D-04)', () => {
  it('minimal and new_version', () => {
    expect(PROFILE_STAGES.minimal).toEqual(['scan', 'register', 'normalize', 'file']);
    expect(nextStage('minimal', 'scan')).toBe('register');
    expect(nextStage('minimal', 'normalize')).toBe('file');
    expect(nextStage('minimal', 'file')).toBeNull();
    expect(nextStage('new_version', 'normalize')).toBe('cleanup');
    expect(nextStage('new_version', 'ocr')).toBe('file');
  });
});
