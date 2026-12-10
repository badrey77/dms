import { describe, expect, it } from 'vitest';
import { FolderCreated, createEvent, type EventEnvelope } from '@dms/contracts/events';
import type { Tx } from '@dms/db';
import { OutboxValidationError, OutboxWriter } from './index.js';

function fakeTrx() {
  const rows: Record<string, unknown>[] = [];
  const trx = { insertInto: () => ({ values: (v: Record<string, unknown>) => ({ execute: async () => void rows.push(v) }) }) };
  return { trx: trx as unknown as Tx, rows };
}

const TENANT = '0193b3a0-0000-7000-8000-000000000001';
const FOLDER = '0193b3a0-0000-7000-8000-000000000002';

describe('OutboxWriter (T1.04)', () => {
  it('writes a validated envelope', async () => {
    const { trx, rows } = fakeTrx();
    const env = createEvent(FolderCreated, {
      tenantId: TENANT,
      actor: { type: 'user', id: 'u' },
      aggregateId: FOLDER,
      payload: { folderId: FOLDER, parentId: null, name: 'Root', rowVersion: 0 },
    });
    await new OutboxWriter().write(trx, env);
    expect(rows[0]).toMatchObject({ tenant_id: TENANT, id: env.eventId, type: 'folder.created', aggregate_type: 'folder', aggregate_id: FOLDER });
  });

  it('rejects unknown types, bad payloads and missing tenants', async () => {
    const { trx, rows } = fakeTrx();
    const good = createEvent(FolderCreated, { tenantId: TENANT, actor: { type: 'system', id: null }, aggregateId: FOLDER, payload: { folderId: FOLDER, parentId: null, name: 'x', rowVersion: 1 } });
    const w = new OutboxWriter();
    await expect(w.write(trx, { ...good, type: 'nope.never' })).rejects.toBeInstanceOf(OutboxValidationError);
    await expect(w.write(trx, { ...good, payload: { folderId: 'x' } } as EventEnvelope)).rejects.toBeInstanceOf(OutboxValidationError);
    await expect(w.write(trx, { ...good, tenantId: null })).rejects.toBeInstanceOf(OutboxValidationError);
    expect(rows).toHaveLength(0);
  });
});
