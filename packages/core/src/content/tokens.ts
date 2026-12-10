/** DI tokens of the PIPE contexts (content, capture, pipeline). */

/** `BlobStore` (@dms/storage): S3 adapter in apps, `MemoryBlobStore` in tests. */
export const BLOB_STORE = Symbol('BlobStore');

/** `JobQueue` (@dms/queue) used to enqueue pipeline stages (send-only in the API, shared with the worker). */
export const PIPE_JOB_QUEUE = Symbol('PipeJobQueue');

/** ClamAV scanner port (`scan` stage). */
export const MALWARE_SCANNER = Symbol('MalwareScanner');
