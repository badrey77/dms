import { EventEmitter } from 'node:events';
import type { PgBoss } from 'pg-boss';
import { describe, expect, it, vi } from 'vitest';
import { TenantContextError } from './envelope.js';
import { defaultTxAdapter, PgBossJobQueue } from './pg-boss-job-queue.js';
import { defineQueue } from './queue-definition.js';

const T = '0190a8e2-7c4b-7def-8abc-00000000000a';

function stubBoss() {
  const boss = Object.assign(new EventEmitter(), {
    send: vi.fn(async () => 'job-1'),
    schedule: vi.fn(async () => undefined),
  });
  return { boss, queue: new PgBossJobQueue({ boss: boss as unknown as PgBoss }) };
}

describe('PgBossJobQueue (stubbed pg-boss)', () => {
  it('sends the envelope with tenant group, namespaced singleton and the tx as db', async () => {
    const { boss, queue } = stubBoss();
    const def = defineQueue<{ n: number }>('ingest.scan');
    const tx = { executeSql: vi.fn() };
    await queue.send(def, { n: 1 }, { tenantId: T, singletonKey: 'k', priority: 5, tx });
    expect(boss.send).toHaveBeenCalledWith(
      'ingest.scan',
      { v: 1, tenantId: T, payload: { n: 1 } },
      { singletonKey: `${T}:k`, priority: 5, group: { id: T }, db: tx },
    );
  });

  it('refuses tenant-less sends and tenant schedules before touching pg-boss', async () => {
    const { boss, queue } = stubBoss();
    const def = defineQueue('ingest.scan');
    await expect(queue.send(def, {})).rejects.toBeInstanceOf(TenantContextError);
    await expect(queue.schedule(def, '* * * * *', {})).rejects.toBeInstanceOf(TenantContextError);
    expect(boss.send).not.toHaveBeenCalled();
    expect(boss.schedule).not.toHaveBeenCalled();
  });
});

describe('defaultTxAdapter', () => {
  it('passes pg-boss Db objects through', () => {
    const db = { executeSql: vi.fn() };
    expect(defaultTxAdapter(db)).toBe(db);
  });

  it('wraps a Kysely transaction (what Db.tx yields) with fromKysely', async () => {
    const executeQuery = vi.fn(async () => ({ rows: [{ id: 'x' }] }));
    const db = defaultTxAdapter({ executeQuery });
    const res = await db.executeSql('select $1::text as id', ['x']);
    expect(res.rows).toEqual([{ id: 'x' }]);
    expect(executeQuery).toHaveBeenCalledWith(
      expect.objectContaining({ sql: 'select $1::text as id', parameters: ['x'] }),
    );
  });

  it('rejects anything else', () => {
    expect(() => defaultTxAdapter({})).toThrow(TypeError);
  });
});
