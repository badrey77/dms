import { Injectable, Logger } from '@nestjs/common';
import type { CaptureSourceConfig } from '@dms/contracts';
import { sql } from '@dms/db';
import { DatabaseService } from '../platform/database.js';
import { SecretRefs } from '../tenancy/secret-refs.js';
import { DirectoryAdapter } from './adapters/directory.adapter.js';
import { GraphAdapter } from './adapters/graph.adapter.js';
import { ImapAdapter } from './adapters/imap.adapter.js';
import { S3PrefixAdapter } from './adapters/s3-prefix.adapter.js';
import { emptyTally, type CaptureAdapter, type PollTally } from './adapters/types.js';
import { CaptureIngestService, type CaptureSourceRow } from './capture-ingest.service.js';

export interface PollReport {
  sourceId: string;
  name: string;
  status: 'ok' | 'error';
  error?: string;
  tally: PollTally;
}

/**
 * Looks at the capture sources of one tenant (T10.21-T10.23). `capture.poll` runs it per tenant every few seconds: a source is
 * polled when it is enabled and its `poll_seconds` passed since the last poll (or when asked for by id). The outcome and the
 * running counts are stored on the source row, which is what the admin screen shows. One source failing never stops the others.
 */
@Injectable()
export class CapturePoller {
  readonly #log = new Logger('CapturePoller');
  readonly #adapters: Record<CaptureSourceConfig['kind'], CaptureAdapter>;

  constructor(
    private readonly database: DatabaseService,
    private readonly ingest: CaptureIngestService,
    private readonly secrets: SecretRefs,
    directory: DirectoryAdapter,
    s3: S3PrefixAdapter,
    imap: ImapAdapter,
    graph: GraphAdapter,
  ) {
    this.#adapters = { directory, s3_prefix: s3, imap, graph };
  }

  async pollTenant(tenantId: string, only?: { sourceId?: string | undefined }): Promise<PollReport[]> {
    const due = await this.database.db.tx({ tenantId }, async (trx) => {
      let q = trx.selectFrom('capture_source').selectAll();
      if (only?.sourceId) q = q.where('id', '=', only.sourceId);
      else
        q = q
          .where('enabled', '=', true)
          .where(sql<boolean>`last_poll_at is null or last_poll_at < now() - make_interval(secs => poll_seconds)`);
      return q.orderBy('name').execute();
    });
    const reports: PollReport[] = [];
    for (const r of due) {
      const source: CaptureSourceRow = {
        id: r.id,
        tenantId,
        name: r.name,
        kind: r.kind as CaptureSourceRow['kind'],
        config: r.config as CaptureSourceConfig,
        secretRef: r.secret_ref,
        targetFolderId: r.target_folder_id,
        runAsUserId: r.run_as_user_id,
        pollSeconds: r.poll_seconds,
      };
      reports.push(await this.pollOne(source));
    }
    return reports;
  }

  private async pollOne(source: CaptureSourceRow): Promise<PollReport> {
    let tally = emptyTally();
    let error: string | undefined;
    try {
      const secret = source.secretRef ? this.secrets.resolve(source.secretRef) : undefined;
      tally = await this.#adapters[source.kind].poll({ source, secret, ingest: this.ingest });
    } catch (e) {
      error = (e as Error).message.slice(0, 1000);
      tally = (e as { tally?: PollTally }).tally ?? tally;
      this.#log.warn(`source ${source.name} (${source.kind}) failed: ${error}`);
    }
    await this.database.db.tx({ tenantId: source.tenantId }, async (trx) => {
      await sql`update capture_source set
                  last_poll_at = now(),
                  last_status = ${error ? 'error' : 'ok'},
                  last_error = ${error ?? null},
                  counts = jsonb_build_object(
                    'ingested', coalesce((counts->>'ingested')::int, 0) + ${tally.ingested},
                    'skipped',  coalesce((counts->>'skipped')::int, 0) + ${tally.skipped},
                    'failed',   coalesce((counts->>'failed')::int, 0) + ${tally.failed})
                where id = ${source.id}`.execute(trx);
    });
    return { sourceId: source.id, name: source.name, status: error ? 'error' : 'ok', ...(error && { error }), tally };
  }
}
