import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { newId, type AuditVerify } from '@dms/contracts';
import { sql, type Tx } from '@dms/db';

export const GENESIS_HASH = '0'.repeat(64);
/** Events can commit this long after their `occurred_at` and still be picked up after the chain head. */
const COMMIT_LAG = '10 minutes';

/** hash(n) = sha256_hex(hash(n-1) || '|' || canonical(event)) — the formula of migration 0015. */
export function chainHash(prevHash: string, canonical: string): string {
  return createHash('sha256').update(`${prevHash}|${canonical}`).digest('hex');
}

export interface SealResult {
  sealed: number;
  headSeq: number | null;
  headHash: string | null;
}

/**
 * Audit tamper evidence (T2.07, D-11): one hash chain per tenant over `audit_event`, appended by the worker
 * (`audit.seal`, every few seconds) and recomputed by `verify` (`GET /audit/verify`, `pnpm audit:verify`).
 * Both run in the tenant's RLS transaction. The canonical row text comes from SQL (`audit_event_canonical`).
 */
@Injectable()
export class AuditSealService {
  /** Seal up to `limit` unsealed events of the tenant in the current transaction (serialized per tenant). */
  async seal(trx: Tx, limit = 5000): Promise<SealResult> {
    await sql`select pg_advisory_xact_lock(hashtextextended('audit.seal:' || app_current_tenant()::text, 0))`.execute(trx);
    const head = await sql<{ seq: string; hash: string; audit_occurred_at: Date }>`
      select seq, hash, audit_occurred_at from audit_seal order by seq desc limit 1`.execute(trx);
    let seq = head.rows[0] ? Number(head.rows[0].seq) : 0;
    let prev = head.rows[0]?.hash ?? GENESIS_HASH;
    const since = head.rows[0] ? sql`and e.occurred_at > ${head.rows[0].audit_occurred_at}::timestamptz - ${COMMIT_LAG}::interval` : sql``;
    const rows = await sql<{ id: string; occurred_at: Date; canonical: string }>`
      select e.id, e.occurred_at, audit_event_canonical(e) as canonical
        from audit_event e
       where not exists (select 1 from audit_seal s where s.audit_id = e.id) ${since}
       order by e.occurred_at, e.id
       limit ${limit}`.execute(trx);
    if (!rows.rows.length) return { sealed: 0, headSeq: seq || null, headHash: seq ? prev : null };
    const values = rows.rows.map((r) => {
      seq += 1;
      const hash = chainHash(prev, r.canonical);
      const v = { tenant_id: sql<string>`app_current_tenant()`, id: newId(), seq, audit_id: r.id, audit_occurred_at: r.occurred_at, prev_hash: prev, hash };
      prev = hash;
      return v;
    });
    for (let i = 0; i < values.length; i += 1000) await trx.insertInto('audit_seal').values(values.slice(i, i + 1000)).execute();
    return { sealed: values.length, headSeq: seq, headHash: prev };
  }

  /** Recompute the whole chain of the tenant; the first broken link is reported. */
  async verify(trx: Tx): Promise<AuditVerify> {
    const batch = 5000;
    let prev = GENESIS_HASH;
    let expectSeq = 1;
    let sealed = 0;
    let headSeq: number | null = null;
    for (;;) {
      const rows = await sql<{ seq: string; audit_id: string; prev_hash: string; hash: string; canonical: string | null }>`
        select s.seq, s.audit_id, s.prev_hash, s.hash, audit_event_canonical(e) as canonical
          from audit_seal s left join audit_event e on e.id = s.audit_id and e.tenant_id = s.tenant_id
         where s.seq >= ${expectSeq}
         order by s.seq
         limit ${batch}`.execute(trx);
      for (const r of rows.rows) {
        const seq = Number(r.seq);
        const fail = (reason: NonNullable<AuditVerify['mismatch']>['reason']) => ({ seq, auditId: r.audit_id, reason });
        let mismatch: AuditVerify['mismatch'] = null;
        if (seq !== expectSeq) mismatch = fail('seq_gap');
        else if (r.prev_hash !== prev) mismatch = fail('prev_hash_mismatch');
        else if (r.canonical === null) mismatch = fail('event_missing');
        else if (chainHash(prev, r.canonical) !== r.hash) mismatch = fail('hash_mismatch');
        if (mismatch) return { ok: false, sealed, checked: sealed, firstBadSeq: seq, unsealed: await unsealedCount(trx), headSeq, headHash: headSeq ? prev : null, mismatch };
        prev = r.hash;
        headSeq = seq;
        sealed += 1;
        expectSeq += 1;
      }
      if (rows.rows.length < batch) break;
    }
    return { ok: true, sealed, checked: sealed, firstBadSeq: null, unsealed: await unsealedCount(trx), headSeq, headHash: headSeq ? prev : null, mismatch: null };
  }
}

async function unsealedCount(trx: Tx): Promise<number> {
  const r = await sql<{ n: string }>`select count(*) as n from audit_event e where not exists (select 1 from audit_seal s where s.audit_id = e.id)`.execute(trx);
  return Number(r.rows[0]!.n);
}
