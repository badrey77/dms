import { describe, expect, it, vi } from 'vitest';
import { AppError } from '@dms/core';
import { parsePurgeArgs, runPurge, type PurgeDeps } from './devms-purge.js';

const ID = '01920000-0000-7000-8000-000000000001';

const deps = (over: Partial<PurgeDeps> = {}): PurgeDeps => ({
  tenant: async () => ({ id: 't1' }),
  inTenant: (_slug, fn) => fn(),
  purge: async (documentId) => ({ documentId, name: 'a.pdf', versionCount: 2, bytes: 10 }),
  trashedIds: async () => ['d1', 'd2'],
  gc: async () => ({ status: 'ok', error: null, stats: { deleted: 3, bytes: 99 } }),
  ...over,
});

describe('devms-purge arguments', () => {
  it('one document, with the optional name and GC', () => {
    expect(parsePurgeArgs(['--tenant', 'ACME', '--document', ID, '--confirm-name', 'a.pdf', '--gc-now'])).toEqual({
      tenant: 'acme', document: ID, confirmName: 'a.pdf', emptyTrash: false, olderThanDays: 0, gcNow: true,
    });
  });

  it('empty trash with an age', () => {
    expect(parsePurgeArgs(['--tenant', 'acme', '--empty-trash', '--older-than-days', '30'])).toMatchObject({ emptyTrash: true, olderThanDays: 30 });
  });

  it.each([
    [['--empty-trash'], /--tenant/],
    [['--tenant', 'acme'], /is required/],
    [['--tenant', 'acme', '--document', 'x'], /invalid --document/],
    [['--tenant', 'acme', '--document', ID, '--empty-trash'], /exclude/],
    [['--tenant', 'acme', '--empty-trash', '--older-than-days', '-1'], /older-than-days/],
    [['--tenant', 'acme', '--empty-trash', '--confirm-name', 'x'], /--confirm-name/],
    [['--tenant', 'acme', '--bogus'], /bogus/],
  ])('refuses %j', (argv, message) => {
    expect(() => parsePurgeArgs(argv)).toThrow(message);
  });
});

describe('devms-purge run', () => {
  const base = { tenant: 'acme', emptyTrash: true, olderThanDays: 0, gcNow: false };

  it('keeps going past a refused document in the whole trash and says so', async () => {
    const purge = vi.fn(async (documentId: string) => {
      if (documentId === 'd1') throw new AppError('LEGAL_HOLD_ACTIVE', 'Under legal hold: Case');
      return { documentId, name: 'b.pdf', versionCount: 1, bytes: 5 };
    });
    const r = await runPurge(deps({ purge }), base);
    expect(r.exitCode).toBe(0);
    expect(r.lines[0]).toBe('refused d1 LEGAL_HOLD_ACTIVE: Under legal hold: Case');
    expect(r.lines[2]).toBe('1 document(s) permanently deleted, 1 kept, 5 bytes of versions');
    expect(r.lines[3]).toMatch(/next garbage collection/);
  });

  it('fails on a refused named document and on an unexpected error', async () => {
    const held = async () => {
      throw new AppError('RECORD_FROZEN', 'Record');
    };
    expect((await runPurge(deps({ purge: held }), { ...base, emptyTrash: false, document: ID })).exitCode).toBe(1);
    const boom = async () => {
      throw new Error('database gone');
    };
    expect((await runPurge(deps({ purge: boom }), base)).exitCode).toBe(1);
  });

  it('runs the GC only with --gc-now', async () => {
    const gc = vi.fn(deps().gc);
    expect((await runPurge(deps({ gc }), base)).exitCode).toBe(0);
    expect(gc).not.toHaveBeenCalled();
    const r = await runPurge(deps({ gc }), { ...base, gcNow: true });
    expect(gc).toHaveBeenCalledWith('t1');
    expect(r.lines.at(-1)).toBe('garbage collection: 3 blob(s) deleted, 99 bytes freed');
  });
});
