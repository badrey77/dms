/** Presigned URLs: tenant-prefixed key and a short lifetime (≤ 60 s, D-13); unusable from another tenant's ids. */
export default {
  name: 'storage',
  async run(ctx) {
    const doc = ctx.acme.ids.documents[0];
    const r = await ctx.raw(ctx.acme.session, 'GET', `/api/v1/documents/${doc}/content`);
    const location = r.headers.location ?? r.json?.url;
    if (!location) {
      ctx.check('presigned content URL issued to acme', false, `status ${r.status}, no Location`);
      return;
    }
    const u = new URL(location);
    const expires = Number(u.searchParams.get('X-Amz-Expires'));
    ctx.check('presigned URL is under tenants/<acme id>/', decodeURIComponent(u.pathname).includes(`tenants/${ctx.acme.tenantId}/`), u.pathname);
    ctx.check('presigned URL expires within 60 s', expires > 0 && expires <= 60, `X-Amz-Expires=${expires}`);
    const g = await ctx.raw(ctx.globex.session, 'GET', `/api/v1/documents/${doc}/content`);
    ctx.check('globex cannot get a presigned URL for an acme document', g.status === 404, String(g.status));
  },
};
