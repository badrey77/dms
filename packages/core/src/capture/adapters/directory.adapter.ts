import { Inject, Injectable } from '@nestjs/common';
import { mkdir, readFile, readdir, rename, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Env } from '@dms/config';
import { AppError } from '../../platform/errors.js';
import { ENV } from '../../platform/tokens.js';
import { baseName } from '../mime.js';
import { emptyTally, stamp, type AdapterContext, type CaptureAdapter, type PollTally } from './types.js';

/** Files younger than this are still being copied into the folder: look at them again next poll. */
export const SETTLE_MS = 2000;
/** Names the adapter never reads (its own bookkeeping folders). */
const SKIP_DIRS = new Set(['processed', 'failed']);

/**
 * Watched folder (T10.21): the files of `<CAPTURE_DIR_ROOT>/<config.path>`, top level only. A file is ingested once its size
 * and modification time stopped changing for `SETTLE_MS`, then moved to `processed/<timestamp>-<name>` so it is never taken
 * twice (`capture_seen` backs this up when the move fails). A file that cannot be ingested (rights, quota, sidecar down)
 * stays in place and the error is reported on the source; the next poll tries again.
 */
@Injectable()
export class DirectoryAdapter implements CaptureAdapter {
  constructor(@Inject(ENV) private readonly env: Pick<Env, 'CAPTURE_DIR_ROOT'>) {}

  async poll({ source, ingest }: AdapterContext): Promise<PollTally> {
    if (source.config.kind !== 'directory') throw new AppError('INTERNAL', 'not a directory source');
    const root = resolve(this.env.CAPTURE_DIR_ROOT);
    const dir = resolve(root, source.config.path);
    if (dir !== root && !dir.startsWith(root + sep)) throw new AppError('VALIDATION_FAILED', 'The path is outside the capture root');
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (e) {
      throw new AppError('NOT_FOUND', `The folder "${source.config.path}" cannot be read: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    const tally = emptyTally();
    let firstError: unknown;
    for (const name of names.sort()) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const path = join(dir, name);
      const st = await stat(path).catch(() => undefined);
      if (!st?.isFile() || st.size === 0 || Date.now() - st.mtimeMs < SETTLE_MS) continue;
      try {
        const data = new Uint8Array(await readFile(path));
        const res = await ingest.ingestFile(source, { filename: baseName(name), data, itemKey: `${name}|${st.size}|${Math.trunc(st.mtimeMs)}` });
        if (res.status === 'skipped') tally.skipped++;
        else tally.ingested++;
        await mkdir(join(dir, 'processed'), { recursive: true });
        await rename(path, join(dir, 'processed', `${stamp()}-${name}`));
      } catch (e) {
        tally.failed++;
        firstError ??= e;
      }
    }
    if (firstError) throw Object.assign(firstError instanceof Error ? firstError : new Error(String(firstError)), { tally });
    return tally;
  }
}
