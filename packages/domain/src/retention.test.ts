import { describe, expect, it } from 'vitest';
import { actionBlock, actionStates, addPeriod, computeRetentionClock, formatPeriod, parsePeriod, resolveRetention } from './retention.js';

const D = (s: string) => new Date(s);

describe('periods', () => {
  it('parses ISO 8601 years, months and days', () => {
    expect(parsePeriod('P7Y')).toEqual({ years: 7, months: 0, days: 0 });
    expect(parsePeriod('P1Y6M')).toEqual({ years: 1, months: 6, days: 0 });
    expect(parsePeriod('P90D')).toEqual({ years: 0, months: 0, days: 90 });
    expect(parsePeriod('P2Y3M4D')).toEqual({ years: 2, months: 3, days: 4 });
  });
  it.each(['', 'P', 'P0Y', 'PT1H', 'P1W', '7Y', 'P-1Y', 'P1.5Y', 'p7y', 'P7Y1Y'])('rejects %j', (t) => expect(parsePeriod(t)).toBeNull());
  it('formats back', () => {
    expect(formatPeriod({ years: 7, months: 0, days: 0 })).toBe('P7Y');
    expect(formatPeriod({ years: 1, months: 6, days: 10 })).toBe('P1Y6M10D');
  });
  it('adds calendar periods in UTC, clamping month ends', () => {
    expect(addPeriod(D('2026-03-15T10:00:00Z'), { years: 7, months: 0, days: 0 }).toISOString()).toBe('2033-03-15T10:00:00.000Z');
    expect(addPeriod(D('2026-01-31T00:00:00Z'), { years: 0, months: 1, days: 0 }).toISOString()).toBe('2026-02-28T00:00:00.000Z');
    expect(addPeriod(D('2024-02-29T00:00:00Z'), { years: 1, months: 0, days: 0 }).toISOString()).toBe('2025-02-28T00:00:00.000Z');
    expect(addPeriod(D('2026-12-20T00:00:00Z'), { years: 0, months: 0, days: 15 }).toISOString()).toBe('2027-01-04T00:00:00.000Z');
    expect(addPeriod(D('2026-11-30T00:00:00Z'), { years: 0, months: 3, days: 0 }).toISOString()).toBe('2027-02-28T00:00:00.000Z');
  });
});

describe('resolveRetention (document > nearest folder > template)', () => {
  const base = { documentId: 'd', documentScheduleId: null, folderChain: [], templateId: null, templateScheduleId: null };
  it('nothing assigned resolves to null', () => expect(resolveRetention(base)).toBeNull());
  it('template only', () => expect(resolveRetention({ ...base, templateId: 't', templateScheduleId: 's-t' })).toEqual({ scheduleId: 's-t', source: 'template', sourceId: 't' }));
  it('a template without a document template is ignored', () => expect(resolveRetention({ ...base, templateScheduleId: 's-t' })).toBeNull());
  it('folder beats template', () =>
    expect(resolveRetention({ ...base, templateId: 't', templateScheduleId: 's-t', folderChain: [{ folderId: 'f1', scheduleId: 's-f' }] })).toEqual({ scheduleId: 's-f', source: 'folder', sourceId: 'f1' }));
  it('the nearest folder wins over its ancestors', () =>
    expect(
      resolveRetention({
        ...base,
        folderChain: [
          { folderId: 'f3', scheduleId: null },
          { folderId: 'f2', scheduleId: 's-2' },
          { folderId: 'f1', scheduleId: 's-1' },
        ],
      }),
    ).toEqual({ scheduleId: 's-2', source: 'folder', sourceId: 'f2' }));
  it('document beats everything', () =>
    expect(resolveRetention({ ...base, documentScheduleId: 's-d', templateId: 't', templateScheduleId: 's-t', folderChain: [{ folderId: 'f1', scheduleId: 's-f' }] })).toEqual({
      scheduleId: 's-d',
      source: 'document',
      sourceId: 'd',
    }));
});

describe('computeRetentionClock', () => {
  const period = { years: 7, months: 0, days: 0 };
  const created = D('2026-01-10T00:00:00Z');
  const filed = D('2026-01-12T00:00:00Z');
  const declared = D('2026-02-01T00:00:00Z');
  it('created trigger', () => expect(computeRetentionClock({ trigger: 'created', period, createdAt: created, filedAt: null, declaredAt: null })?.dueAt.toISOString()).toBe('2033-01-10T00:00:00.000Z'));
  it('filed trigger waits for filing', () => {
    expect(computeRetentionClock({ trigger: 'filed', period, createdAt: created, filedAt: null, declaredAt: null })).toBeNull();
    expect(computeRetentionClock({ trigger: 'filed', period, createdAt: created, filedAt: filed, declaredAt: null })?.startAt).toEqual(filed);
  });
  it('declared trigger waits for the declaration', () => {
    expect(computeRetentionClock({ trigger: 'declared', period, createdAt: created, filedAt: filed, declaredAt: null })).toBeNull();
    expect(computeRetentionClock({ trigger: 'declared', period, createdAt: created, filedAt: filed, declaredAt: declared })?.dueAt.toISOString()).toBe('2033-02-01T00:00:00.000Z');
  });
  it('event trigger is a stub until an event date exists', () => {
    expect(computeRetentionClock({ trigger: 'event', period, createdAt: created, filedAt: filed, declaredAt: declared })).toBeNull();
    expect(computeRetentionClock({ trigger: 'event', period, createdAt: created, filedAt: null, declaredAt: null, eventAt: declared })?.startAt).toEqual(declared);
  });
});

describe('action guards', () => {
  const holds = [{ id: 'h1', name: 'Case 2026-17' }];
  it('nothing blocks a plain document', () => {
    for (const s of Object.values(actionStates({ isRecord: false, holds: [] }))) expect(s).toEqual({ allowed: true, reason: null });
  });
  it('a hold blocks only delete, with the hold names', () => {
    const s = actionStates({ isRecord: false, holds });
    expect(s.delete).toEqual({ allowed: false, reason: { code: 'LEGAL_HOLD_ACTIVE', holds } });
    expect(s.editContent.allowed && s.checkOut.allowed && s.editMetadata.allowed).toBe(true);
  });
  it('a record freezes everything', () => {
    const s = actionStates({ isRecord: true, holds: [] });
    for (const a of ['delete', 'checkOut', 'checkIn', 'editContent', 'editMetadata', 'redact', 'restoreVersion'] as const) expect(s[a].reason).toEqual({ code: 'RECORD_FROZEN' });
  });
  it('hold wins over record for delete (the more specific refusal)', () => expect(actionBlock('delete', { isRecord: true, holds })?.code).toBe('LEGAL_HOLD_ACTIVE'));
});
