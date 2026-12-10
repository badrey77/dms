import { Inject, Injectable } from '@nestjs/common';
import { loadItems } from '../../capture/ingest-jobs.js';
import { CORE_INGEST_PORT, type CoreIngestPort } from '../../repository/core-ingest.port.js';
import { StageError } from '../errors.js';
import type { StageContext, StageHandler, StageOutcome } from '../stage.js';

/**
 * `register` (T1.25, D-04 stage 2): hands the promoted original to CORE (`CoreIngestPort.registerFromIngest`),
 * which creates the document (`captured`, v1) or version n+1 of the check-in target and releases its lock.
 * Runs inside the advance transaction; CORE is idempotent on the job id, and the orchestrator never advances
 * twice, so replays create nothing new.
 */
@Injectable()
export class RegisterStage implements StageHandler {
  readonly stage = 'register' as const;

  constructor(@Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { job } = ctx;
    return {
      commit: async (trx) => {
        const item = (await loadItems(trx, job.id)).find((i) => i.role === 'primary');
        if (!item?.sha256 || !item.mime || item.sizeBytes === null)
          throw new StageError('INTERNAL', 'register before scan promoted the original');
        const target =
          job.targetFolderId !== null
            ? { kind: 'folder' as const, folderId: job.targetFolderId, name: item.filename }
            : { kind: 'document' as const, documentId: job.targetDocumentId! };
        const res = await this.core.registerFromIngest(trx, {
          ingestJobId: job.id,
          submittedBy: job.createdBy,
          target,
          original: {
            blobSha256: item.sha256,
            mime: item.mime,
            sizeBytes: item.sizeBytes,
            originalFilename: item.filename,
            pageCount: null,
          },
          ...(job.comment !== null && { comment: job.comment }),
          profile: job.profile,
        });
        await trx
          .updateTable('ingest_job')
          .set({
            document_id: res.documentId,
            version_id: res.versionId,
            version_no: res.versionNo,
          })
          .where('id', '=', job.id)
          .execute();
        return {
          documentId: res.documentId,
          versionId: res.versionId,
          versionNo: res.versionNo,
          created: res.created,
        };
      },
    };
  }
}

/**
 * `file` (T1.25, D-04 stage 9): `CoreIngestPort.fileFromIngest` moves the document `filed → active` (a no-op
 * for `new_version` jobs, whose document keeps its status). The orchestrator then completes the job and emits
 * `ingest.completed` in the same transaction.
 */
@Injectable()
export class FileStage implements StageHandler {
  readonly stage = 'file' as const;

  constructor(@Inject(CORE_INGEST_PORT) private readonly core: CoreIngestPort) {}

  async run(ctx: StageContext): Promise<StageOutcome> {
    const { job } = ctx;
    if (!job.documentId) throw new StageError('INTERNAL', 'file before register');
    return {
      commit: async (trx) => {
        await this.core.fileFromIngest(trx, { ingestJobId: job.id, documentId: job.documentId! });
      },
    };
  }
}
