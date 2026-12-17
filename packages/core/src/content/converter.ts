import { Inject, Injectable } from '@nestjs/common';
import type { Env } from '@dms/config';
import { ENV } from '../platform/tokens.js';
import { EML, HTML, type ConvertibleMime } from '../pipeline/sniff.js';
import { emlToHtml } from './eml.js';

/** A failed conversion. 4xx (password-protected, corrupt, unsupported) are permanent; 5xx, timeouts and network errors retry. */
export class ConversionError extends Error {
  override name = 'ConversionError';
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`gotenberg ${status}: ${detail}`);
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export interface ConverterPort {
  /** The PDF rendition of an Office, HTML or e-mail original. */
  toPdf(
    input: { mime: ConvertibleMime; filename: string; data: Uint8Array },
    opts?: { signal?: AbortSignal; traceparent?: string },
  ): Promise<Uint8Array>;
}

export const CONVERTER_PORT = Symbol('ConverterPort');

/**
 * Gotenberg client (T8.22, https://gotenberg.dev). Office and ODF go through LibreOffice
 * (`/forms/libreoffice/convert`), HTML and e-mail through Chromium (`/forms/chromium/convert/html`; an `.eml` is
 * first turned into one HTML page with its headers and body, see {@link emlToHtml}).
 */
@Injectable()
export class GotenbergConverter implements ConverterPort {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(@Inject(ENV) env: Pick<Env, 'GOTENBERG_URL' | 'GOTENBERG_TIMEOUT_MS'>) {
    this.baseUrl = env.GOTENBERG_URL.replace(/\/$/, '');
    this.timeoutMs = env.GOTENBERG_TIMEOUT_MS;
  }

  async toPdf(
    input: { mime: ConvertibleMime; filename: string; data: Uint8Array },
    opts: { signal?: AbortSignal; traceparent?: string } = {},
  ): Promise<Uint8Array> {
    const form = new FormData();
    let path: string;
    if (input.mime === HTML || input.mime === EML) {
      const html = input.mime === EML ? emlToHtml(input.data) : Buffer.from(input.data).toString('utf8');
      form.append('files', new Blob([html], { type: 'text/html' }), 'index.html');
      path = '/forms/chromium/convert/html';
    } else {
      // LibreOffice picks the filter from the extension: keep the original's.
      const ext = input.filename.split('.').pop()?.toLowerCase() || 'docx';
      form.append('files', new Blob([Buffer.from(input.data)]), `document.${ext}`);
      path = '/forms/libreoffice/convert';
    }
    const signals = [AbortSignal.timeout(this.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        body: form,
        headers: opts.traceparent ? { 'gotenberg-trace': opts.traceparent.split('-')[1] ?? '' } : {},
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      throw new ConversionError(0, (e as Error).message);
    }
    if (!res.ok) throw new ConversionError(res.status, (await res.text()).slice(0, 500));
    const pdf = new Uint8Array(await res.arrayBuffer());
    if (pdf.length < 8 || Buffer.from(pdf.subarray(0, 5)).toString('latin1') !== '%PDF-')
      throw new ConversionError(502, 'the converter did not return a PDF');
    return pdf;
  }
}
