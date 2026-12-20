import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { Env } from '@dms/config';
import {
  BarcodesResponse,
  CleanupResponse,
  InspectResponse,
  OcrResponse,
  RedactResponse,
  RenderResponse,
  TextLayerResponse,
  ToPdfResponse,
  type BarcodesRequest,
  type CleanupRequest,
  type InspectRequest,
  type OcrRequest,
  type RedactRequest,
  type RenderRequest,
  type TextLayerRequest,
  type ToPdfRequest,
} from '@dms/contracts';
import { ENV } from '../platform/tokens.js';

/** A failed sidecar call. 4xx are permanent for the caller (bad input); 5xx, timeouts and network errors are retryable. */
export class ImagingError extends Error {
  override name = 'ImagingError';
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
  ) {
    super(`imaging ${status} ${code}: ${detail}`);
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }
}

export interface ImagingPort {
  inspect(req: InspectRequest, opts?: CallOptions): Promise<InspectResponse>;
  render(req: RenderRequest, opts?: CallOptions): Promise<RenderResponse>;
  toPdf(req: ToPdfRequest, opts?: CallOptions): Promise<ToPdfResponse>;
  /** Embedded text layer of pages (T3.20), returned inline; nothing is stored by the sidecar. */
  textLayer(req: TextLayerRequest, opts?: CallOptions): Promise<TextLayerResponse>;
  /** Deskew/despeckle (T8.20): one cleaned PDF written to the derived volume. */
  cleanup(req: CleanupRequest, opts?: CallOptions): Promise<CleanupResponse>;
  /** OCR (T8.20, T8.24): words with boxes, confidence and direction, in logical order, returned inline. */
  ocr(req: OcrRequest, opts?: CallOptions): Promise<OcrResponse>;
  /** Redaction burn-in (T11.20): the burned image-only PDF on the derived volume and the OCR of the burned pages. */
  redact(req: RedactRequest, opts?: CallOptions): Promise<RedactResponse>;
  /** Barcodes of the pages (T10.21), decoded by the sidecar. */
  barcodes(req: BarcodesRequest, opts?: CallOptions): Promise<BarcodesResponse>;
}

export interface CallOptions {
  traceparent?: string;
  signal?: AbortSignal;
  /** Overrides the client timeout for this call (OCR runs minutes). */
  timeoutMs?: number;
}

export const IMAGING_PORT = Symbol('ImagingPort');

/** HTTP client of the imaging sidecar (D-26): JSON in, JSON out, responses validated with the shared contract. */
@Injectable()
export class ImagingClient implements ImagingPort {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly ocrTimeoutMs: number;

  constructor(
    @Inject(ENV) env: Pick<Env, 'IMAGING_URL' | 'IMAGING_TIMEOUT_MS'> & Partial<Pick<Env, 'IMAGING_OCR_TIMEOUT_MS'>>,
  ) {
    this.baseUrl = env.IMAGING_URL.replace(/\/$/, '');
    this.timeoutMs = env.IMAGING_TIMEOUT_MS;
    this.ocrTimeoutMs = env.IMAGING_OCR_TIMEOUT_MS ?? 330_000;
  }

  inspect(req: InspectRequest, opts?: CallOptions): Promise<InspectResponse> {
    return this.call('/inspect', req, InspectResponse, opts);
  }

  render(req: RenderRequest, opts?: CallOptions): Promise<RenderResponse> {
    return this.call('/render', { format: 'webp', ...req }, RenderResponse, opts);
  }

  toPdf(req: ToPdfRequest, opts?: CallOptions): Promise<ToPdfResponse> {
    return this.call('/to-pdf', req, ToPdfResponse, opts);
  }

  textLayer(req: TextLayerRequest, opts?: CallOptions): Promise<TextLayerResponse> {
    return this.call('/text-layer', req, TextLayerResponse, opts);
  }

  cleanup(req: CleanupRequest, opts?: CallOptions): Promise<CleanupResponse> {
    return this.call('/cleanup', req, CleanupResponse, { timeoutMs: this.ocrTimeoutMs, ...opts });
  }

  barcodes(req: BarcodesRequest, opts?: CallOptions): Promise<BarcodesResponse> {
    return this.call('/barcodes', req, BarcodesResponse, { timeoutMs: this.ocrTimeoutMs, ...opts });
  }

  redact(req: RedactRequest, opts?: CallOptions): Promise<RedactResponse> {
    return this.call('/redact', req, RedactResponse, { timeoutMs: this.ocrTimeoutMs, ...opts });
  }

  ocr(req: OcrRequest, opts?: CallOptions): Promise<OcrResponse> {
    return this.call('/ocr', req, OcrResponse, { timeoutMs: this.ocrTimeoutMs, ...opts });
  }

  private async call<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    opts: CallOptions = {},
  ): Promise<T> {
    const signals = [AbortSignal.timeout(opts.timeoutMs ?? this.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(opts.traceparent ? { traceparent: opts.traceparent } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (e) {
      throw new ImagingError(0, 'UNREACHABLE', (e as Error).message);
    }
    const text = await res.text();
    if (!res.ok) {
      let code = 'HTTP_ERROR';
      let detail = text.slice(0, 500);
      try {
        const p = JSON.parse(text) as { code?: string; detail?: string; title?: string };
        code = p.code ?? code;
        detail = p.detail ?? p.title ?? detail;
      } catch {
        /* not problem+json */
      }
      throw new ImagingError(res.status, code, detail);
    }
    return schema.parse(JSON.parse(text));
  }
}
