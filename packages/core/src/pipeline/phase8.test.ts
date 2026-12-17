import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROFILE_STAGES } from '@dms/contracts';
import type { Tx } from '@dms/db';
import { emlToHtml } from '../content/eml.js';
import { classifyError } from './errors.js';
import { ImagingError } from '../content/imaging.client.js';
import { resolveOcrLanguage } from './ocr-language.js';
import { nextStage } from './orchestrator.js';
import { sniff } from './sniff.js';

const FIXTURES = new URL('../../../../tools/demo/fixtures/', import.meta.url);
const bytes = (n: string) => new Uint8Array(readFileSync(new URL(n, FIXTURES)));
const text = (s: string) => new Uint8Array(Buffer.from(s));

describe('sniff: convertible types (T8.22)', () => {
  it('recognises an OOXML container from its first entries, with a matching extension', () => {
    expect(sniff(bytes('memo.docx'), undefined, { filename: 'memo.docx' })).toMatchObject({
      ok: true,
      mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
  });

  it('refuses the same bytes under another extension, and a ZIP that is no Office file', () => {
    expect(sniff(bytes('memo.docx'), undefined, { filename: 'memo.xlsx' })).toMatchObject({ ok: false });
    expect(sniff(bytes('memo.docx'))).toMatchObject({ ok: false });
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(40), Buffer.from('a.txt')]);
    expect(sniff(new Uint8Array(zip), undefined, { filename: 'a.docx' })).toMatchObject({ ok: false });
  });

  it('HTML needs a doctype or <html> and an .html/.htm name', () => {
    expect(sniff(text('<!DOCTYPE html><html></html>'), undefined, { filename: 'a.html' })).toMatchObject({ ok: true, mime: 'text/html' });
    expect(sniff(text('  <html lang=en>'), undefined, { filename: 'a.htm' })).toMatchObject({ ok: true });
    expect(sniff(text('<html>'), undefined, { filename: 'a.txt' })).toMatchObject({ ok: false });
    expect(sniff(text('hello'), undefined, { filename: 'a.html' })).toMatchObject({ ok: false });
  });

  it('an e-mail needs RFC 5322 headers and .eml', () => {
    const eml = text('From: a@b.c\r\nTo: d@e.f\r\nSubject: Hi\r\n\r\nbody');
    expect(sniff(eml, undefined, { filename: 'm.eml' })).toMatchObject({ ok: true, mime: 'message/rfc822' });
    expect(sniff(eml, undefined, { filename: 'm.txt' })).toMatchObject({ ok: false });
    expect(sniff(text('just some prose\r\nwith lines'), undefined, { filename: 'm.eml' })).toMatchObject({ ok: false });
  });

  it('executables stay refused whatever the name', () => {
    expect(sniff(text('MZ\x90\x00'), undefined, { filename: 'a.docx' })).toMatchObject({ ok: false, detected: 'application/x-msdownload' });
  });
});

describe('profiles and errors (T8.21)', () => {
  it('full runs cleanup and ocr after normalize; classify, extract, validate follow', () => {
    expect(PROFILE_STAGES.full).toEqual(['scan', 'register', 'normalize', 'cleanup', 'ocr', 'classify', 'extract', 'validate', 'file']);
    expect(nextStage('full', 'ocr')).toBe('classify');
    expect(nextStage('new_version', 'normalize')).toBe('cleanup');
  });

  it('an unknown OCR language is an OCR_FAILED the queue does not retry; a sidecar outage is retryable', () => {
    const lang = classifyError(new ImagingError(422, 'UNSUPPORTED_LANGUAGE', 'deu'));
    expect(lang).toMatchObject({ code: 'OCR_FAILED', retryable: false });
    expect(classifyError(new ImagingError(503, 'OCR_UNAVAILABLE', 'down'))).toMatchObject({ code: 'INTERNAL', retryable: true });
  });
});

describe('resolveOcrLanguage (T8.24)', () => {
  const trx = {} as Tx;
  const job = (ocrLanguage?: string) => ({ options: ocrLanguage ? { ocrLanguage } : {}, targetFolderId: 'f1' });
  const settings = {
    folderLanguage: async (_t: Tx, id: string) => (id === 'f1' ? 'fas+eng' : undefined),
    tenantLanguage: async () => 'ara',
  };

  it('job option, then folder, then tenant, then the env default', async () => {
    expect(await resolveOcrLanguage(trx, job('ara+eng'), settings, 'auto')).toEqual({ language: 'ara+eng', source: 'job' });
    expect(await resolveOcrLanguage(trx, job(), settings, 'auto')).toEqual({ language: 'fas+eng', source: 'folder' });
    expect(await resolveOcrLanguage(trx, { ...job(), targetFolderId: 'f2' }, settings, 'auto')).toEqual({ language: 'ara', source: 'tenant' });
    expect(await resolveOcrLanguage(trx, job(), undefined, 'auto')).toEqual({ language: 'auto', source: 'default' });
  });
});

describe('emlToHtml', () => {
  const mail = [
    'From: =?utf-8?B?w4lsw6hhbmU=?= <a@example.com>',
    'To: b@example.com',
    'Subject: Quarterly',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="XX"',
    '',
    '--XX',
    'Content-Type: multipart/alternative; boundary="YY"',
    '',
    '--YY',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'plain version',
    '--YY',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<p>Caf=C3=A9 <b onclick="x()">body</b></p><script>alert(1)</script><img src="http://evil.example/p.png">',
    '--YY--',
    '--XX',
    'Content-Type: application/pdf; name="report.pdf"',
    'Content-Disposition: attachment; filename="report.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERg==',
    '--XX--',
    '',
  ].join('\r\n');

  it('shows headers and the html body, strips active content and remote images, lists attachments', () => {
    const html = emlToHtml(text(mail));
    expect(html).toContain('Élèane');
    expect(html).toContain('Subject</th><td>Quarterly');
    expect(html).toContain('Café <b>body</b>');
    expect(html).not.toMatch(/script|onclick|evil\.example/);
    expect(html).toContain('Attachments:</b> report.pdf');
  });

  it('falls back to the escaped plain text part', () => {
    const html = emlToHtml(text('From: a@b.c\r\nSubject: x\r\n\r\n1 < 2 & done'));
    expect(html).toContain('1 &lt; 2 &amp; done');
  });
});
