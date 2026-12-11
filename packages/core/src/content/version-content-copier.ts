import { Injectable } from '@nestjs/common';
import { sql, type Tx } from '@dms/db';
import type { VersionContentPort } from '../repository/version-content.port.js';

type Table = 'page' | 'rendition';

/** Columns that identify a row of `page` / `rendition` rather than describe its content. */
const IDENTITY_COLUMNS = new Set(['id', 'version_id', 'created_at']);

/**
 * Copies every `page` and `rendition` row of a version to another version that points at the same original blob
 * (restore as new, T3.01): same pages, page images, text and renditions, so the viewer works on the new version at
 * once. The column lists come from the catalog, so columns added to these tables later are copied too.
 */
@Injectable()
export class VersionContentCopier implements VersionContentPort {
  #columns: Promise<Record<Table, string[]>> | null = null;

  async copyDerived(trx: Tx, input: { fromVersionId: string; toVersionId: string }): Promise<{ pages: number; renditions: number }> {
    const cols = await this.columns(trx);
    const pages = await copyRows(trx, 'page', cols.page, input);
    const renditions = await copyRows(trx, 'rendition', cols.rendition, input);
    return { pages, renditions };
  }

  private columns(trx: Tx): Promise<Record<Table, string[]>> {
    this.#columns ??= (async () => {
      const r = await sql<{ table_name: Table; column_name: string }>`
        select table_name::text as table_name, column_name::text as column_name from information_schema.columns
         where table_schema = current_schema() and table_name in ('page', 'rendition')
         order by table_name, ordinal_position`.execute(trx);
      const out: Record<Table, string[]> = { page: [], rendition: [] };
      for (const row of r.rows) if (!IDENTITY_COLUMNS.has(row.column_name)) out[row.table_name].push(row.column_name);
      return out;
    })().catch((e: unknown) => {
      this.#columns = null;
      throw e;
    });
    return this.#columns;
  }
}

async function copyRows(trx: Tx, table: Table, columns: string[], input: { fromVersionId: string; toVersionId: string }): Promise<number> {
  const list = sql.join(columns.map((c) => sql.ref(c)));
  const r = await sql`
    insert into ${sql.table(table)} (id, version_id, ${list})
    select gen_random_uuid(), ${input.toVersionId}::uuid, ${list}
      from ${sql.table(table)} where version_id = ${input.fromVersionId}::uuid
    on conflict do nothing`.execute(trx);
  return Number(r.numAffectedRows ?? 0);
}
