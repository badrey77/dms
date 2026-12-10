import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Metrics, createLogger, withContext } from './index.js';

function capture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(String(chunk)));
      cb();
    },
  });
  return { lines, stream };
}

describe('logger', () => {
  it('redacts secrets and carries tenant and request context', () => {
    const { lines, stream } = capture();
    const log = withContext(createLogger({ service: 'test' }, stream), { tenantId: 't1', requestId: 'r1' });
    log.info({ req: { headers: { authorization: 'Bearer abc', cookie: 'dms_sid=x' } }, session: { refreshToken: 'rt' } }, 'hi');
    const line = lines[0]!;
    expect(line.tenantId).toBe('t1');
    expect(line.requestId).toBe('r1');
    expect(JSON.stringify(line)).not.toContain('abc');
    expect(JSON.stringify(line)).not.toContain('dms_sid=x');
    expect(JSON.stringify(line)).not.toContain('"rt"');
  });
});

describe('metrics', () => {
  it('refuses tenant labels', () => {
    const m = new Metrics({ service: 't', defaultMetrics: false });
    expect(() => m.counter('x_total', 'x', ['tenantId'])).toThrow(/High-cardinality/);
  });

  it('renders registered metrics', async () => {
    const m = new Metrics({ service: 't', defaultMetrics: false });
    m.httpServerDuration().observe({ method: 'GET', route: '/x', status: '200' }, 0.01);
    expect(await m.render()).toContain('http_server_duration_seconds_bucket');
  });
});
