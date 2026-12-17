import {
  ApiError,
  completeUpload,
  createFolder,
  createIngest,
  createUpload,
  listFolderChildren,
  newIdempotencyKey,
  type CreateUploadResponse,
} from '@dms/api-client';
import Uppy, { type Body, type Meta, type UppyFile } from '@uppy/core';
import AwsS3 from '@uppy/aws-s3';

/** The API's single-PUT limit and its multipart part size (docs/planning/phase1-interfaces.md, uploads). */
export const SINGLE_PUT_MAX = 64 * 1024 * 1024;
export const PART_SIZE = 16 * 1024 * 1024;

/** A file with the folder path it came from (`Reports/2026/q1.pdf`), when a folder was chosen or dropped. */
export interface PickedFile {
  file: File;
  relativePath?: string;
}

export type UploaderFile = UppyFile<Meta, Body>;

export interface UploaderOptions {
  /** Destination folder id; a file's `relativePath` directories are created under it. */
  getDestination: () => string;
  /** `undefined` = inherit (folder, then workspace default). */
  getOcrLanguage: () => string | undefined;
  onJob: (fileId: string, jobId: string) => void;
  onFailed: (fileId: string, error: unknown) => void;
}

/** Finds or creates `segments` under `parentId` (a 409 means someone created it meanwhile: list again). */
export async function ensureFolderPath(parentId: string, segments: string[], cache: Map<string, string>, signal?: AbortSignal): Promise<string> {
  let current = parentId;
  let key = parentId;
  for (const name of segments) {
    key += `/${name}`;
    const known = cache.get(key);
    if (known) {
      current = known;
      continue;
    }
    const find = async () => {
      let cursor: string | undefined;
      do {
        const page = await listFolderChildren(current, { limit: 200, cursor }, undefined, signal);
        const hit = page.items.find((i) => i.kind === 'folder' && i.name === name);
        if (hit) return hit.id;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return null;
    };
    let id = await find();
    if (!id) {
      try {
        id = (await createFolder({ name, parentId: current }, undefined, signal)).id;
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) id = await find();
        else throw e;
      }
    }
    if (!id) throw new Error(`Could not create folder ${name}`);
    cache.set(key, id);
    current = id;
  }
  return current;
}

/**
 * Uppy (core + AWS S3 plugin) against the API's own multipart contract (T8.40): `POST /uploads` gives the presigned URLs (one PUT, or all
 * part URLs up front), the plugin PUTs them with retries and resume of the remaining parts, `POST /uploads/{id}/complete` closes the
 * upload and `POST /ingest` starts the job (one per file; Idempotency-Key per file).
 */
export function createUploader(opts: UploaderOptions) {
  const uppy = new Uppy<Meta, Body>({ autoProceed: false, allowMultipleUploadBatches: true });
  const created = new Map<string, CreateUploadResponse>();
  const ingestKeys = new Map<string, string>();
  const folderCache = new Map<string, string>();
  /** Parts already in the bucket, per file: the API has no list-parts route, and a resume (after offline) asks for them. */
  const sentParts = new Map<string, Map<number, string>>();

  const create = async (file: UploaderFile, signal?: AbortSignal) => {
    const known = created.get(file.id);
    if (known) return known;
    const c = await createUpload({ filename: file.name ?? 'file', size: file.size ?? 0, contentType: file.type || 'application/octet-stream' }, newIdempotencyKey(), signal);
    created.set(file.id, c);
    return c;
  };
  const strip = (headers: Record<string, string>) => Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'content-length'));

  uppy.use(AwsS3, {
    shouldUseMultipart: (file) => (file.size ?? 0) > SINGLE_PUT_MAX,
    getChunkSize: () => PART_SIZE,
    retryDelays: [0, 1000, 3000, 5000, 10_000, 30_000],
    limit: 3,
    async getUploadParameters(file, { signal }) {
      const c = await create(file, signal);
      if (c.target.kind !== 'single') throw new Error('Unexpected upload target');
      return { method: c.target.request.method as 'PUT', url: c.target.request.url, headers: strip(c.target.request.headers) };
    },
    async createMultipartUpload(file) {
      const c = await create(file);
      if (c.target.kind !== 'multipart') throw new Error('Unexpected upload target');
      if (c.target.partSize !== PART_SIZE) throw new Error(`Unexpected part size ${c.target.partSize}`);
      return { uploadId: c.id, key: c.id };
    },
    async signPart(file, { partNumber }) {
      const c = created.get(file.id);
      const part = c?.target.kind === 'multipart' ? c.target.parts.find((p) => p.partNumber === partNumber) : undefined;
      if (!part) throw new Error(`No URL for part ${partNumber}`);
      return { url: part.url, headers: strip(part.headers) };
    },
    // Without these, a resumed upload would send again (or, in Uppy 4, crash on) the parts it already finished.
    listParts: async (file) => [...(sentParts.get(file.id) ?? new Map<number, string>())].map(([PartNumber, ETag]) => ({ PartNumber, ETag })),
    abortMultipartUpload: async () => undefined,
    async completeMultipartUpload(file, { parts, signal }) {
      const c = created.get(file.id);
      if (!c) throw new Error('Upload not created');
      await completeUpload(c.id, { parts: parts.map((p) => ({ partNumber: p.PartNumber ?? 0, etag: p.ETag ?? '' })) }, signal);
      return { location: c.id };
    },
  });

  uppy.on('s3-multipart:part-uploaded', (file, part) => {
    if (!file || !part.PartNumber || !part.ETag) return;
    const parts = sentParts.get(file.id) ?? new Map<number, string>();
    parts.set(part.PartNumber, part.ETag);
    sentParts.set(file.id, parts);
  });

  uppy.on('upload-success', (file) => {
    if (!file) return;
    sentParts.delete(file.id);
    void (async () => {
      try {
        const c = created.get(file.id);
        if (!c) throw new Error('Upload not created');
        if (c.target.kind === 'single') await completeUpload(c.id, {});
        const rel = file.meta.relativePath as string | undefined;
        const dirs = rel ? rel.split('/').slice(0, -1).filter(Boolean) : [];
        const target = dirs.length ? await ensureFolderPath(opts.getDestination(), dirs, folderCache) : opts.getDestination();
        let key = ingestKeys.get(file.id);
        if (!key) ingestKeys.set(file.id, (key = newIdempotencyKey()));
        const ocrLanguage = opts.getOcrLanguage();
        const job = await createIngest({ uploadIds: [c.id], targetFolderId: target, ...(ocrLanguage ? { ocrLanguage } : {}) }, key);
        opts.onJob(file.id, job.id);
      } catch (e) {
        opts.onFailed(file.id, e);
      }
    })();
  });

  return { uppy };
}
