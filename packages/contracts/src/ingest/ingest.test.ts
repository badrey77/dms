import { describe, expect, it } from 'vitest';
import {
  CreateIngestRequest,
  IngestJob,
  ListIngestQuery,
  PROFILE_STAGES,
  StageName,
} from './ingest.js';

const A = '0190a8e2-7c4b-7def-8abc-00000000000a';
const B = '0190a8e2-7c4b-7def-8abc-00000000000b';

describe('ingest contracts', () => {
  it('needs exactly one target', () => {
    expect(CreateIngestRequest.safeParse({ uploadIds: [A], targetFolderId: B }).success).toBe(true);
    expect(CreateIngestRequest.safeParse({ uploadIds: [A], targetDocumentId: B }).success).toBe(
      true,
    );
    expect(CreateIngestRequest.safeParse({ uploadIds: [A] }).success).toBe(false);
    expect(
      CreateIngestRequest.safeParse({ uploadIds: [A], targetFolderId: B, targetDocumentId: B })
        .success,
    ).toBe(false);
    expect(CreateIngestRequest.safeParse({ uploadIds: [], targetFolderId: B }).success).toBe(false);
    expect(
      CreateIngestRequest.safeParse({ uploadIds: [A], targetFolderId: B, extra: 1 }).success,
    ).toBe(false);
  });

  it('profiles list stages in canonical order (D-04)', () => {
    const order = StageName.options;
    for (const stages of Object.values(PROFILE_STAGES)) {
      const idx = stages.map((s) => order.indexOf(s));
      expect(idx).toEqual([...idx].sort((a, b) => a - b));
      expect(stages[0]).toBe('scan');
      expect(stages.at(-1)).toBe('file');
    }
  });

  it('list query coerces and bounds limit', () => {
    expect(ListIngestQuery.parse({ limit: '20', submittedBy: 'me' })).toMatchObject({
      limit: 20,
      submittedBy: 'me',
    });
    expect(ListIngestQuery.parse({}).limit).toBe(50);
    expect(ListIngestQuery.safeParse({ limit: '500' }).success).toBe(false);
  });

  it('accepts a minimal queued job', () => {
    const now = '2026-12-10T10:00:00.000Z';
    const job = {
      id: A,
      status: 'queued',
      profile: 'minimal',
      source: 'upload',
      stage: null,
      stages: PROFILE_STAGES.minimal,
      targetFolderId: B,
      targetDocumentId: null,
      documentId: null,
      versionNo: null,
      submittedBy: B,
      items: [
        {
          uploadId: A,
          role: 'primary',
          orderNo: 0,
          filename: 'a.pdf',
          sha256: null,
          mimeType: null,
        },
      ],
      runs: [],
      errors: [],
      result: null,
      createdAt: now,
      updatedAt: now,
    };
    expect(IngestJob.parse(job)).toEqual(job);
  });
});
