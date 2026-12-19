import type { CaptureSourceRow, CaptureIngestService } from '../capture-ingest.service.js';

export interface PollTally {
  ingested: number;
  skipped: number;
  failed: number;
}

export interface AdapterContext {
  source: CaptureSourceRow;
  /** The decrypted secret of the source (IMAP password, Graph client secret), or undefined. */
  secret: string | undefined;
  ingest: CaptureIngestService;
  signal?: AbortSignal | undefined;
}

/** One poll of one source. Throws when the source as a whole cannot be read (connection, credentials, quota). */
export interface CaptureAdapter {
  poll(ctx: AdapterContext): Promise<PollTally>;
}

export const emptyTally = (): PollTally => ({ ingested: 0, skipped: 0, failed: 0 });

/** UTC `yyyymmdd-hhmmss`, prefixed to moved files so a name can come back without a clash. */
export function stamp(d = new Date()): string {
  return d.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}
