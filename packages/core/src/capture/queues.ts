import { defineQueue } from '@dms/queue';

/** Per tenant: poll the capture sources that are due (`sourceId` = poll that one source now, T10.21). */
export const CAPTURE_POLL = defineQueue<{ sourceId?: string }>('capture.poll', {
  retryLimit: 0,
  expireInSeconds: 15 * 60,
  deleteAfterSeconds: 3600,
});

/** Per tenant: blob garbage collection (T10.25). */
export const BLOB_GC = defineQueue<Record<string, never>>('maintenance.gc', { retryLimit: 1, expireInSeconds: 30 * 60 });
/** Per tenant: re-hash a sample of blobs (T10.25). */
export const BLOB_SCRUB = defineQueue<Record<string, never>>('maintenance.scrub', { retryLimit: 1, expireInSeconds: 30 * 60 });
