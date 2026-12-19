import { Inject, Injectable } from '@nestjs/common';
import { newId } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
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
        await linkEmailFamily(trx, job.id, job.createdBy, job.options.link, res.documentId);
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

/**
 * E-mail families (T10.22): an attachment's job carries `options.link = {jobId, type}` naming the job of its e-mail. Whichever of
 * the two registers last creates the `attachment_of` link (attachment -> e-mail); both directions are handled here so that the
 * order the jobs run in does not matter. A replay inserts nothing new (unique link per pair and type).
 */
export async function linkEmailFamily(
  trx: Tx,
  jobId: string,
  userId: string,
  link: { jobId: string; type: 'attachment_of' } | undefined,
  documentId: string,
): Promise<void> {
  const insert = (from: string, to: string, type: string) =>
    sql`insert into document_link (tenant_id, id, from_document_id, to_document_id, link_type, created_by)
        values (app_current_tenant(), ${newId()}, ${from}, ${to}, ${type}, ${userId})
        on conflict (tenant_id, from_document_id, to_document_id, link_type) do nothing`.execute(trx);
  if (link) {
    // FOR SHARE: when the e-mail and an attachment register at the same moment, neither plain read would see the other's uncommitted
    // document, and no link would be made. The lock waits for the e-mail's register to commit (then reads its document), or makes the
    // e-mail's update wait for this one (then its children query below sees this attachment).
    const parent = await trx.selectFrom('ingest_job').select('document_id').where('id', '=', link.jobId).forShare().executeTakeFirst();
    if (parent?.document_id && parent.document_id !== documentId) await insert(documentId, parent.document_id, link.type);
  }
  const children = await trx
    .selectFrom('ingest_job')
    .select('document_id')
    .where(sql<boolean>`options -> 'link' ->> 'jobId' = ${jobId}`)
    .where('document_id', 'is not', null)
    .execute();
  for (const c of children) if (c.document_id && c.document_id !== documentId) await insert(c.document_id, documentId, 'attachment_of');
}
