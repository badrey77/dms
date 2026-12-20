/**
 * Annotations, stamps and bulk operations across tenants (T6.01-T6.03): globex's admin cannot read, create, change or
 * delete acme's annotations, cannot read an acme operation, and a globex operation naming acme documents changes
 * nothing of acme (its items fail NOT_FOUND). Stamps are per tenant (globex has its own four).
 */
import { randomUUID } from 'node:crypto';

export default {
  name: 'annotations',
  async run(ctx) {
    const { acme, globex } = ctx;
    const doc = acme.ids.annotationDocument ?? acme.ids.documents[0];
    const own = await ctx.raw(acme.session, 'POST', `/api/v1/documents/${doc}/annotations`, { type: 'rectangle', geometry: { page: 1, x: 0.05, y: 0.05, w: 0.1, h: 0.1 } });
    // The probe annotation is removed again; a 4xx here only means the admin cannot annotate this document.
    const aid = own.status === 201 ? own.json.id : (acme.ids.annotations?.[0] ?? randomUUID());
    ctx.check('acme admin: probe annotation created', own.status === 201 ? true : 'warn', String(own.status));

    const list = await ctx.raw(globex.session, 'GET', `/api/v1/documents/${doc}/annotations`);
    ctx.check('globex GET acme annotations', list.status === 404, String(list.status));
    const one = await ctx.raw(globex.session, 'GET', `/api/v1/documents/${doc}/annotations/${aid}`);
    ctx.check('globex GET one acme annotation', one.status === 404, String(one.status));
    const mk = await ctx.raw(globex.session, 'POST', `/api/v1/documents/${doc}/annotations`, { type: 'note', geometry: { page: 1, x: 0, y: 0, w: 0.1, h: 0.1 }, payload: { text: 'probe' } });
    ctx.check('globex POST annotation on an acme document', mk.status === 404, String(mk.status));
    const upd = await ctx.raw(globex.session, 'PATCH', `/api/v1/documents/${doc}/annotations/${aid}`, { color: '#000000' }, { headers: { 'If-Match': 'W/"0"' } });
    ctx.check('globex PATCH an acme annotation', upd.status === 404, String(upd.status));
    const del = await ctx.raw(globex.session, 'DELETE', `/api/v1/documents/${doc}/annotations/${aid}`);
    ctx.check('globex DELETE an acme annotation', del.status === 404, String(del.status));
    const vm = await ctx.raw(globex.session, 'GET', `/api/v1/documents/${doc}/versions/1/metadata`);
    ctx.check('globex GET acme version metadata', vm.status === 404, String(vm.status));
    // Phase 11: redaction apply, run list and phrase finder.
    const rv = `/api/v1/documents/${doc}/versions/1`;
    const ra = await ctx.raw(globex.session, 'POST', `${rv}/redactions/apply`, { reason: 'probe' });
    ctx.check('globex POST apply redactions on an acme document', ra.status === 404, String(ra.status));
    const rl = await ctx.raw(globex.session, 'GET', `${rv}/redactions`);
    ctx.check('globex GET acme redaction runs', rl.status === 404, String(rl.status));
    const rf = await ctx.raw(globex.session, 'GET', `${rv}/text/find?q=probe`);
    ctx.check('globex GET find-text on an acme document', rf.status === 404, String(rf.status));

    const gs = await ctx.raw(globex.session, 'GET', '/api/v1/stamps');
    const acmeStamps = new Set(acme.ids.stamps ?? []);
    ctx.check('globex stamps: its own catalogue, none of acme', gs.status === 200 && gs.json.items.length > 0 && !gs.json.items.some((s) => acmeStamps.has(s.id)), `${gs.json?.items?.length ?? gs.status} stamps`);
    for (const id of (acme.ids.stamps ?? []).slice(0, 2)) {
      const p = await ctx.raw(globex.session, 'PATCH', `/api/v1/stamps/${id}`, { label: 'probe' }, { headers: { 'If-Match': 'W/"0"' } });
      ctx.check(`globex PATCH acme stamp ${id.slice(0, 8)}`, p.status === 404, String(p.status));
      const d = await ctx.raw(globex.session, 'DELETE', `/api/v1/stamps/${id}`);
      ctx.check(`globex DELETE acme stamp ${id.slice(0, 8)}`, d.status === 404, String(d.status));
    }

    // An acme operation that changes nothing (a move into the folder the document is already in).
    const info = await ctx.raw(acme.session, 'GET', `/api/v1/documents/${doc}`);
    const folderId = info.json?.folderId ?? info.json?.document?.folderId;
    if (info.status === 200 && folderId) {
      const op = await ctx.raw(acme.session, 'POST', '/api/v1/operations', { type: 'move', documentIds: [doc], targetFolderId: folderId });
      ctx.check('acme admin: no-op move operation accepted', op.status === 202, String(op.status));
      if (op.status === 202) {
        const r = await ctx.raw(globex.session, 'GET', `/api/v1/operations/${op.json.id}`);
        ctx.check('globex GET an acme operation', r.status === 404, String(r.status));
      }
    }
    // Globex names an acme document and an acme folder: the operation is accepted but every item fails NOT_FOUND.
    const mine = await ctx.raw(globex.session, 'POST', '/api/v1/operations', { type: 'trash', documentIds: [doc] });
    if (mine.status === 202) {
      let done;
      for (let i = 0; i < 30 && !done; i += 1) {
        const r = await ctx.raw(globex.session, 'GET', `/api/v1/operations/${mine.json.id}`);
        if (r.status === 200 && !['queued', 'running'].includes(r.json.status)) done = r.json;
        else await new Promise((res) => setTimeout(res, 500));
      }
      ctx.check('globex trash operation naming an acme document: every item fails NOT_FOUND', !!done && done.items.every((i) => i.status === 'failed' && i.errorCode === 'NOT_FOUND'), done ? JSON.stringify(done.items.map((i) => i.errorCode)) : 'did not finish (is the worker running?)');
    } else ctx.check('globex operation request', false, String(mine.status));
    const folder = acme.ids.folders[1] ?? acme.ids.folders[0];
    const toAcme = await ctx.raw(globex.session, 'POST', '/api/v1/operations', { type: 'move', documentIds: [randomUUID()], targetFolderId: folder });
    ctx.check('globex move operation targeting an acme folder', toAcme.status === 404, String(toAcme.status));

    if (own.status === 201) await ctx.raw(acme.session, 'DELETE', `/api/v1/documents/${doc}/annotations/${aid}`);
  },
};
