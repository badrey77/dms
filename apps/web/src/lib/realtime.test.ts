import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRealtime, type EventSourceLike } from './realtime';

class FakeSource implements EventSourceLike {
  static all: FakeSource[] = [];
  listeners = new Map<string, (e: MessageEvent<string>) => void>();
  closed = false;
  onopen: ((e: Event) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor() {
    FakeSource.all.push(this);
  }
  addEventListener(type: string, l: (e: MessageEvent<string>) => void) {
    this.listeners.set(type, l);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data: unknown) {
    this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent<string>);
  }
}

afterEach(() => {
  FakeSource.all = [];
  vi.useRealTimers();
});

describe('realtime stream', () => {
  it('notification.created refetches the bell and the notifications page', () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const stop = startRealtime(qc, { createSource: () => new FakeSource() });
    FakeSource.all[0]!.emit('notification.created', { notificationId: 'n1' });
    expect(spy).toHaveBeenCalledWith({ predicate: expect.any(Function) });
    stop();
  });

  it('invalidates the job, lists and folders named by the events', () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const stop = startRealtime(qc, { createSource: () => new FakeSource() });
    const es = FakeSource.all[0]!;
    es.emit('ingest.updated', { jobId: 'j1', kind: 'stage_changed', stage: 'ocr', status: 'running', documentId: null });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['/api/v1/ingest', 'j1'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['/api/v1/ingest', 'mine'] });
    spy.mockClear();
    es.emit('document.changed', { documentId: 'd1', folderIds: ['f1', 'f2'], type: 'document.renamed' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['document', 'd1'] });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['/api/v1/folders/f2/children'] });
    spy.mockClear();
    es.emit('folder.changed', { folderId: 'f3', parentIds: ['f1'], type: 'folder.renamed' });
    expect(spy).toHaveBeenCalledWith({ queryKey: ['/api/v1/folders/f1/children'] });
    spy.mockClear();
    es.emit('resync', { reason: 'reconnect' });
    expect(spy).toHaveBeenCalledWith({ refetchType: 'active' });
    stop();
    expect(es.closed).toBe(true);
  });

  it('falls back to polling after repeated errors, then tries the stream again', () => {
    vi.useFakeTimers();
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const stop = startRealtime(qc, { createSource: () => new FakeSource(), maxErrors: 2, pollMs: 1000, retryStreamMs: 5000 });
    const es = FakeSource.all[0]!;
    es.onerror?.(new Event('error'));
    expect(es.closed).toBe(false);
    es.onerror?.(new Event('error'));
    expect(es.closed).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(spy).toHaveBeenCalledWith({ refetchType: 'active' });
    vi.advanceTimersByTime(4000);
    expect(FakeSource.all).toHaveLength(2);
    stop();
  });
});
