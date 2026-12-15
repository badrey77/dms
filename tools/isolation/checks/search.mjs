/**
 * Search leaks across tenants (T5.06): globex's admin searches for acme's document names, field values and
 * template ids, asks for suggestions and lists saved searches. Nothing of acme may come back: no hit, no count, no
 * facet value, no suggestion. (Leaks across ACLs inside a tenant are probed by tools/demo/phase5-probe.mjs.)
 */
function contains(body, needles) {
  const s = JSON.stringify(body);
  return needles.filter((n) => n && s.includes(n));
}

export default {
  name: 'search',
  async run(ctx) {
    const { acme, globex } = ctx;
    const names = [];
    for (const id of acme.ids.documents.slice(0, 5)) {
      const d = await ctx.api(acme.session, 'GET', `/api/v1/documents/${id}`);
      names.push(d.document?.name ?? d.name);
    }
    // Ids and acme's email domain only: names are search words, not leak markers (globex's own fixtures reuse names
    // such as "invoice-acme.pdf", so a name in globex's results is not by itself a leak).
    const needles = [acme.tenantId, ...acme.ids.documents, ...acme.ids.folders, ...(acme.ids.templates ?? []), '@acme.test'].filter(Boolean);
    const own = await ctx.api(acme.session, 'GET', '/api/v1/search?q=&limit=1');
    ctx.check('acme admin: the search index has documents', own.totalEstimate > 0 ? true : 'warn', `${own.totalEstimate} visible (run POST /admin/search/reindex if 0)`);

    for (const name of names.filter(Boolean)) {
      const word = String(name).split(/[^\p{L}\p{N}]+/u).find((w) => w.length >= 3) ?? String(name);
      const r = await ctx.raw(globex.session, 'GET', `/api/v1/search?q=${encodeURIComponent(word)}`);
      const leaked = r.status === 200 ? contains(r.json, needles) : [];
      ctx.check(`globex search "${word}"`, r.status === 200 && leaked.length === 0, r.status === 200 ? `${r.json.totalEstimate} hits, ${leaked.length} acme values` : String(r.status));
      const fz = await ctx.raw(globex.session, 'GET', `/api/v1/search?q=${encodeURIComponent(`${word}~`)}&fuzzy=true`);
      ctx.check(`globex fuzzy "${word}~"`, fz.status === 200 && contains(fz.json, needles).length === 0, String(fz.status));
      const sg = await ctx.raw(globex.session, 'GET', `/api/v1/search/suggest?q=${encodeURIComponent(word.slice(0, 3))}`);
      ctx.check(`globex suggest "${word.slice(0, 3)}"`, sg.status === 200 && contains(sg.json, needles).length === 0, String(sg.status));
    }

    if (acme.ids.templates?.length) {
      const r = await ctx.raw(globex.session, 'POST', '/api/v1/search', { filters: { template: acme.ids.templates.slice(0, 3) } });
      ctx.check('globex POST /search with acme template ids', r.status === 200 && r.json.totalEstimate === 0 && contains(r.json, needles).length === 0, `${r.status} ${r.json?.totalEstimate ?? ''}`);
    }
    const scoped = await ctx.raw(globex.session, 'GET', `/api/v1/search?folderId=${acme.ids.folders[0]}`);
    ctx.check('globex search scoped to an acme folder', scoped.status === 404, String(scoped.status));
    const saved = await ctx.raw(globex.session, 'GET', '/api/v1/saved-searches');
    ctx.check('globex saved searches', saved.status === 200 && contains(saved.json, [...needles, ...(acme.ids.savedSearches ?? [])]).length === 0, String(saved.status));
    for (const id of (acme.ids.savedSearches ?? []).slice(0, 3)) {
      const run = await ctx.raw(globex.session, 'POST', `/api/v1/saved-searches/${id}/run`, {});
      ctx.check(`globex run acme saved search ${id.slice(0, 8)}`, run.status === 404, String(run.status));
    }
    const tree = await ctx.raw(globex.session, 'GET', '/api/v1/admin/folders');
    ctx.check('globex admin folder tree', tree.status === 200 && contains(tree.json, needles).length === 0, String(tree.status));
  },
};
