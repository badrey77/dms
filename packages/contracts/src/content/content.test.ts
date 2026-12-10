import { describe, expect, it } from 'vitest';
import { GetContentQuery, GetPageQuery, PageParams } from './content-read.js';
import {
  CompleteUploadRequest,
  CreateUploadRequest,
  CreateUploadResponse,
  MAX_UPLOAD_BYTES,
} from './uploads.js';

const ID = '0190a8e2-7c4b-7def-8abc-00000000000a';

describe('upload contracts', () => {
  it('validates create requests', () => {
    expect(
      CreateUploadRequest.safeParse({ filename: 'a.pdf', size: 10, contentType: 'application/pdf' })
        .success,
    ).toBe(true);
    expect(
      CreateUploadRequest.safeParse({ filename: 'a.pdf', size: 0, contentType: 'x' }).success,
    ).toBe(false);
    expect(
      CreateUploadRequest.safeParse({ filename: 'a', size: MAX_UPLOAD_BYTES + 1, contentType: 'x' })
        .success,
    ).toBe(false);
    expect(
      CreateUploadRequest.safeParse({ filename: 'a', size: 1, contentType: 'x', sha256: 'AB' })
        .success,
    ).toBe(false);
  });

  it('describes single and multipart targets', () => {
    const base = {
      id: ID,
      status: 'pending',
      filename: 'a.pdf',
      size: 10,
      contentType: 'application/pdf',
      createdAt: '2026-12-10T10:00:00.000Z',
      expiresAt: '2026-12-11T10:00:00.000Z',
    };
    const req = {
      method: 'PUT',
      url: 'http://localhost:9000/x',
      headers: {},
      expiresAt: base.expiresAt,
    };
    expect(
      CreateUploadResponse.safeParse({ ...base, target: { kind: 'single', request: req } }).success,
    ).toBe(true);
    expect(
      CreateUploadResponse.safeParse({
        ...base,
        target: { kind: 'multipart', partSize: 16, parts: [{ ...req, partNumber: 1 }] },
      }).success,
    ).toBe(true);
    expect(
      CompleteUploadRequest.safeParse({ parts: [{ partNumber: 1, etag: '"e"' }] }).success,
    ).toBe(true);
  });
});

describe('content read contracts', () => {
  it('coerces path and query params with defaults', () => {
    expect(PageParams.parse({ id: ID, n: '3' })).toEqual({ id: ID, n: 3 });
    expect(GetPageQuery.parse({})).toEqual({ size: 'view' });
    expect(GetPageQuery.safeParse({ size: 'huge' }).success).toBe(false);
    expect(GetContentQuery.parse({ version: '2' })).toEqual({
      version: 2,
      disposition: 'attachment',
    });
  });
});
