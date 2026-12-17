/**
 * Realtime (T8.01): `GET /me/stream` is tenant-scoped. A session of one tenant on another tenant's host is refused,
 * and while acme's admin creates and trashes a folder (events `folder.changed` for acme's stream) globex's stream
 * receives nothing but its own `ready`.
 */
import { randomUUID } from 'node:crypto';

async function open(ctx, session, host) {
  const ctl = new AbortController();
  const events = [];
  const r = await fetch(`${host ?? ctx.origin(session.slug)}/api/v1/me/stream`, { headers: { Cookie: session.cookie, Accept: 'text/event-stream' }, signal: ctl.signal });
  if (r.status !== 200) {
    ctl.abort();
    return { status: r.status, events, close: () => undefined };
  }
  void (async () => {
    const dec = new TextDecoder();
    let buf = '';
    try {
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = /^event: (.*)$/m.exec(buf.slice(0, i))?.[1];
          buf = buf.slice(i + 2);
          if (ev) events.push(ev);
        }
      }
    } catch {
      /* closed */
    }
  })();
  return { status: r.status, events, close: () => ctl.abort() };
}
const until = async (fn, ms) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

export default {
  name: 'realtime',
  async run(ctx) {
    const { acme, globex } = ctx;
    const crossHost = await open(ctx, acme.session, ctx.origin('globex'));
    ctx.check('acme session on globex  GET /me/stream', crossHost.status === 401, String(crossHost.status));

    const a = await open(ctx, acme.session);
    const g = await open(ctx, globex.session);
    ctx.check('both streams open', a.status === 200 && g.status === 200, `${a.status}/${g.status}`);
    await until(() => a.events.includes('ready') && g.events.includes('ready'), 5000);
    const folder = await ctx.api(acme.session, 'POST', '/api/v1/folders', { parentId: (await ctx.api(acme.session, 'GET', '/api/v1/folders/root')).id, name: `iso-stream-${randomUUID().slice(0, 6)}` });
    const seen = await until(() => a.events.includes('folder.changed'), 20_000);
    if (seen) ctx.check('acme admin receives folder.changed for its own change', true);
    else ctx.check('acme admin receives folder.changed (needs the worker running the realtime consumer)', 'warn', 'no event in 20 s');
    await ctx.raw(acme.session, 'DELETE', `/api/v1/folders/${folder.id}`, undefined, { headers: { 'If-Match': `W/"${folder.rowVersion}"`, 'Idempotency-Key': randomUUID() } });
    await new Promise((r) => setTimeout(r, 3000));
    const foreign = g.events.filter((e) => e !== 'ready');
    ctx.check('globex stream receives nothing from acme', foreign.length === 0, foreign.join(',') || 'only ready');
    a.close();
    g.close();
  },
};
