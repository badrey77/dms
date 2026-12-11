import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { Env } from '@dms/config';
import {
  InspectResponse,
  RenderResponse,
  TextLayerResponse,
  ToPdfResponse,
  type InspectRequest,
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
}

export interface CallOptions {
  traceparent?: string;
  signal?: AbortSignal;
}

export const IMAGING_PORT = Symbol('ImagingPort');

/** HTTP client of the imaging sidecar (D-26): JSON in, JSON out, responses validated with the shared contract. */
@Injectable()
export class ImagingClient implements ImagingPort {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(@Inject(ENV) env: Pick<Env, 'IMAGING_URL' | 'IMAGING_TIMEOUT_MS'>) {
    this.baseUrl = env.IMAGING_URL.replace(/\/$/, '');
    this.timeoutMs = env.IMAGING_TIMEOUT_MS;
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

  private async call<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>,
    opts: CallOptions = {},
  ): Promise<T> {
    const signals = [AbortSignal.timeout(this.timeoutMs), ...(opts.signal ? [opts.signal] : [])];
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
