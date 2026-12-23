import { actionStates, type HoldRef } from '@dms/domain/retention';
import type { DocumentActions } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';
import { AppError } from '../platform/errors.js';

/**
 * Records and legal-hold guards (Phase 14, D-25), shared by every mutating path. Kept free of DI so any service can call it.
 *
 * Holds are evaluated live: a document is held when an active hold has a materialised item for it, OR names it in its
 * scope, OR names a folder (recursive: any ancestor) that contains it. The live part closes the gap between a document
 * entering a held folder and the `holds.reconcile` / event consumer materialising it. Saved-search scopes are only
 * materialised (they cannot be evaluated inside a guard).
 */
export async function activeHoldsOf(trx: Tx, documentId: string, folderId: string): Promise<HoldRef[]> {
  const rows = await sql<{ id: string; name: string }>`
    select h.id, h.name
      from legal_hold h
     where h.status = 'active'
       and (
         exists (select 1 from legal_hold_item i where i.hold_id = h.id and i.document_id = ${documentId}::uuid)
         or h.scope -> 'documents' ? ${documentId}
         or exists (
           select 1
             from jsonb_array_elements(coalesce(h.scope -> 'folders', '[]'::jsonb)) sf
             join folder rf on rf.id = (sf ->> 'id')::uuid
             join folder df on df.id = ${folderId}::uuid
            where df.id = rf.id or (coalesce((sf ->> 'recursive')::boolean, true) and df.path <@ rf.path)
         )
       )
     order by h.created_at, h.id`.execute(trx);
  return rows.rows.map((r) => ({ id: r.id, name: r.name }));
}

/** Materialised holds of many documents (list rows; the flag `document.legal_hold` filters the work). */
export async function holdsOfDocuments(trx: Tx, documentIds: readonly string[]): Promise<Map<string, HoldRef[]>> {
  const out = new Map<string, HoldRef[]>();
  if (!documentIds.length) return out;
  const rows = await sql<{ document_id: string; id: string; name: string }>`
    select i.document_id, h.id, h.name
      from legal_hold_item i join legal_hold h on h.id = i.hold_id and h.status = 'active'
     where i.document_id = any(${sql.val([...documentIds])}::uuid[])
     order by h.created_at, h.id`.execute(trx);
  for (const r of rows.rows) (out.get(r.document_id) ?? out.set(r.document_id, []).get(r.document_id)!).push({ id: r.id, name: r.name });
  return out;
}

export function documentActions(isRecord: boolean, holds: readonly HoldRef[], status?: string): DocumentActions {
  return actionStates({ isRecord, holds, disposed: status === 'disposed' }) as DocumentActions;
}

export type GuardKind = 'content' | 'metadata' | 'delete';

export function frozenError(kind: GuardKind): AppError {
  return new AppError('RECORD_FROZEN', 'Record: content frozen', { reasonCode: 'RECORD_FROZEN', action: kind });
}

export function heldError(holds: readonly HoldRef[]): AppError {
  return new AppError('LEGAL_HOLD_ACTIVE', holds.length ? `Under legal hold: ${holds.map((h) => h.name).join(', ')}` : 'A legal hold is active on this document', { reasonCode: 'LEGAL_HOLD_ACTIVE', holds });
}

/** 409 `RECORD_FROZEN` for a record (content and metadata changes, delete); `delete` also refuses held documents first. */
export function disposedError(): AppError {
  return new AppError('DISPOSED', 'Disposed: the content was destroyed', { reasonCode: 'DISPOSED' });
}

export async function assertDocumentGuard(trx: Tx, doc: { id: string; folderId: string; isRecord: boolean; legalHold: boolean; status?: string }, kind: GuardKind): Promise<void> {
  if (doc.status === 'disposed') throw disposedError();
  if (kind === 'delete') {
    const holds = await activeHoldsOf(trx, doc.id, doc.folderId);
    if (holds.length || doc.legalHold) throw heldError(holds);
  }
  if (doc.isRecord) throw frozenError(kind);
}
