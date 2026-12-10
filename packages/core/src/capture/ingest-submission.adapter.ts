import { Injectable } from '@nestjs/common';
import type { Tx } from '@dms/db';
import type {
  IngestSubmissionPort,
  SubmitCheckinInput,
} from '../repository/ingest-submission.port.js';
import { IngestService } from './ingest.service.js';

/**
 * PIPE's implementation of CORE's {@link IngestSubmissionPort} (check-in with a file, T1.09): a `new_version`
 * ingest job on the checked-out document, created and enqueued in CORE's transaction. CORE has already checked
 * EDIT_CONTENT and the lock; this validates the upload (owner, `uploaded`, not expired, not used).
 *
 * The Idempotency-Key is namespaced (`checkin:`) so it never collides with a `POST /ingest` key of the same user.
 */
@Injectable()
export class IngestSubmissionAdapter implements IngestSubmissionPort {
  constructor(private readonly ingest: IngestService) {}

  async submitCheckin(trx: Tx, input: SubmitCheckinInput): Promise<{ ingestJobId: string }> {
    const { job } = await this.ingest.createJob(trx, {
      userId: input.submittedBy,
      source: 'checkin',
      uploadIds: [input.uploadId],
      target: { kind: 'document', documentId: input.documentId },
      profile: 'new_version',
      ...(input.comment !== null && { comment: input.comment }),
      ...(input.idempotencyKey && {
        idempotencyKey: `checkin:${input.documentId}:${input.idempotencyKey}`,
      }),
      rightsChecked: true,
    });
    return { ingestJobId: job.id };
  }
}
