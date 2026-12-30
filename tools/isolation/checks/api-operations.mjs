/**
 * Every operation of packages/contracts/openapi.json, called with acme's ids:
 *  - with globex's admin session on the globex host → 404 (or 401), never a 2xx/3xx;
 *  - with acme's admin session on the globex host → 401 (a session is bound to its tenant);
 *  - list/search operations (no path id) may answer 200 but must not contain any acme id or name.
 */
import { randomUUID } from 'node:crypto';

/** Routes without any tenant-scoped input: calling them would only create (or, for the logo, remove) globex data. */
const SKIP = new Set(['createGroup', 'createRole', 'createUpload', 'logout', 'login', 'authCallback', 'createTemplate', 'createTag', 'reindexSearch', 'createStamp', 'createOperation', 'removeTenantLogo', 'streamMyEvents', 'bulkCompleteTasks']); // streamMyEvents never ends: the realtime module covers it; bulkCompleteTasks answers 200 with a per-task NOT_FOUND (covered by phase13.int.test.ts)
/** The caller's own data, no tenant-scoped input (a 200 for globex's admin only touches globex's admin): only the cross-host session check runs. */
const SELF = new Set(['readAllNotifications', 'updateNotificationSettings']);
const PUBLIC = new Set(['getLiveness', 'getReadiness', 'login', 'authCallback', 'getSession', 'getTenantLogo']);
/** Public without a session (the sign-in page shows the logo): any session, or none, gets the host's own data. */
const ANONYMOUS = new Set(['getTenantLogo']);

function pick(ids) {
  const folder = ids.folders[1] ?? ids.folders[0];
  return {
    acls: ids.aclId,
    documents: ids.documents[0],
    folders: folder,
    groups: ids.groups[0] ?? randomUUID(),
    ingest: ids.ingestJobs[0] ?? randomUUID(),
    roles: ids.roles[0],
    templates: ids.templates?.[0] ?? randomUUID(),
    uploads: ids.uploads[0] ?? randomUUID(),
    users: ids.users[0],
    'saved-searches': ids.savedSearches?.[0] ?? randomUUID(),
    stamps: ids.stamps?.[0] ?? randomUUID(),
    operations: ids.operations?.[0] ?? randomUUID(),
    'review-items': ids.reviewItems?.[0] ?? randomUUID(),
    'workflow-defs': ids.workflowDefs?.[0] ?? randomUUID(),
    tasks: ids.tasks?.[0] ?? randomUUID(),
    workflows: ids.workflows?.[0] ?? randomUUID(),
    notifications: randomUUID(),
    'retention-schedules': ids.retentionSchedules?.[0] ?? randomUUID(),
    'legal-holds': ids.legalHolds?.[0] ?? randomUUID(),
    dispositions: ids.dispositions?.[0] ?? randomUUID(),
  };
}

function bodyFor(opId, ids) {
  const folder = ids.folders[1] ?? ids.folders[0];
  const user = ids.users[0];
  const b = {
    renameDocument: { name: 'probe.pdf' },
    renameFolder: { name: 'probe' },
    putDocumentAcl: { inherit: true },
    putFolderAcl: { inherit: true },
    breakGlassDocument: { reason: 'tenant isolation probe' },
    checkinDocument: { comment: 'probe' },
    moveDocument: { targetFolderId: folder },
    moveFolder: { targetFolderId: folder },
    updateGroup: { name: 'probe' },
    setGroupMembers: { userIds: [user] },
    updateRole: { name: 'probe' },
    updateUser: { status: 'active' },
    setUserRoles: { roleIds: ids.roles.slice(0, 1) },
    updateNamedAcl: { name: 'probe' },
    completeUpload: {},
    createFolder: { parentId: folder, name: `probe-${randomUUID().slice(0, 8)}` },
    createIngestJob: { uploadIds: ids.uploads.length ? ids.uploads.slice(0, 1) : [randomUUID()], targetFolderId: folder },
    // Phase 4 (T4.01-T4.04)
    updateTemplate: { name: 'probe' },
    addTemplateField: { label: 'probe', type: 'text' },
    updateTemplateField: { label: 'probe' },
    updateDocumentMetadata: { values: {} },
    changeDocumentTemplate: { templateId: ids.templates?.[0] ?? null },
    setDocumentTags: { tags: ['probe'] },
    createDocumentLink: { targetId: ids.documents[1] ?? ids.documents[0], type: 'related' },
    // Phase 5 (T5.04-T5.08)
    searchDocumentsPost: { folderId: folder, q: 'probe' },
    createSavedSearch: { name: `probe-${randomUUID().slice(0, 8)}`, query: { folderId: folder } },
    updateSavedSearch: { name: 'probe' },
    runSavedSearch: {},
    inviteUser: { email: `probe-${randomUUID().slice(0, 8)}@example.test`, groupIds: ids.groups.slice(0, 1) },
    takeFolderOwnership: { reason: 'tenant isolation probe' },
    // Phase 6 (T6.01-T6.03)
    createAnnotation: { type: 'rectangle', geometry: { page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.2 } },
    updateAnnotation: { color: '#000000' },
    updateStamp: { label: 'probe' },
    // Phase 9 (T9.20-T9.23)
    testClassificationRules: { documentId: ids.documents[0] },
    saveReviewDraft: { values: {} },
    reclassifyReviewItem: { templateId: ids.templates?.[0] ?? randomUUID() },
    captureReviewValue: { fieldKey: 'probe', page: 1, x: 0.1, y: 0.1 },
    submitReviewItem: {},
    rejectReviewItem: { reason: 'tenant isolation probe' },
    // Phase 12 (T12.02-T12.04)
    startDocumentWorkflow: { definitionKey: 'probe' },
    cancelWorkflow: { reason: 'tenant isolation probe' },
    completeTask: { outcome: 'approve' },
    addTaskComment: { body: 'probe' },
    // Phase 13 (T13.02-T13.04)
    delegateTask: { toUserId: user },
    replyToWorkflowConnector: { result: 'ok' },
    updateNotificationSettings: { items: [{ eventType: 'task.assigned', email: true }] },
    // Phase 14 (T14.01-T14.04)
    assignRetentionSchedule: { targetType: 'folder', targetId: folder },
    previewRetentionImpact: { targetType: 'folder', targetId: folder },
    updateRetentionSchedule: { name: 'probe' },
    createLegalHold: { name: `probe-${randomUUID().slice(0, 8)}`, scope: { folders: [{ id: folder }] } },
    updateLegalHold: { name: 'probe' },
    releaseLegalHold: { reason: 'tenant isolation probe' },
    declareRecord: {},
    // Phase 15 (T15.01-T15.03)
    approveDisposition: { confirm: 'tenant isolation probe' },
    rejectDisposition: { reason: 'tenant isolation probe' },
    // Permanent deletion: gina holds documents.purge. A wrong confirmation for "empty trash" on purpose (422): the right one would empty globex's trash.
    purgeDocument: { confirmName: 'probe.pdf' },
    emptyTrash: { confirm: 'tenant isolation probe' },
    // Re-extraction of text (admin.pipeline): another tenant's document does not exist here (404).
    reextractText: { documentId: ids.documents[0] },
    createNamedAcl: { name: `probe-${randomUUID().slice(0, 8)}`, entries: [{ principalType: 'user', principalId: user, rights: ['readMeta'] }] },
  };
  return b[opId];
}

function queryFor(params, ids) {
  const folder = ids.folders[1] ?? ids.folders[0];
  const map = {
    folderId: folder,
    documentId: ids.documents[0],
    resourceId: ids.documents[0],
    principalId: ids.users[0],
    principalType: 'user',
    actorId: ids.users[0],
    submittedBy: ids.users[0],
    trashedBy: ids.users[0],
    groupId: ids.groups[0],
    roleId: ids.roles[0],
  };
  const q = new URLSearchParams();
  for (const p of params) if (p.in === 'query' && map[p.name]) q.set(p.name, map[p.name]);
  const s = q.toString();
  return s ? `?${s}` : '';
}

function leaks(body, ctx) {
  const ids = ctx.acme.ids;
  const needles = [
    ctx.acme.tenantId,
    ...ids.folders,
    ...ids.documents,
    ...ids.users,
    ...ids.groups,
    ...ids.roles,
    ...(ids.templates ?? []),
    ...(ids.fields ?? []),
    ...(ids.tags ?? []),
    ...(ids.stamps ?? []),
    ...(ids.annotations ?? []),
    ...(ids.links ?? []),
    ...(ids.workflowDefs ?? []),
    ...(ids.tasks ?? []),
    ...(ids.workflows ?? []),
    ...(ids.retentionSchedules ?? []),
    ...(ids.legalHolds ?? []),
    ...(ids.dispositions ?? []),
    ids.aclId,
    ids.rootName,
    '@acme.test',
  ].filter(Boolean);
  return needles.filter((n) => body.includes(n));
}

export default {
  name: 'api-operations',
  async run(ctx) {
    const ids = ctx.acme.ids;
    const byPrefix = pick(ids);
    for (const [path, item] of Object.entries(ctx.openapi.paths)) {
      for (const [method, op] of Object.entries(item)) {
        const opId = op.operationId ?? `${method} ${path}`;
        if (SKIP.has(opId)) continue;
        const params = op.parameters ?? [];
        const hasPathId = params.some((p) => p.in === 'path');
        const seg = path.split('/')[3];
        const url =
          path
            .replace('/admin/folders/{id}', `/admin/folders/${ids.folders[1] ?? ids.folders[0]}`)
            .replace('{id}', path.includes('{linkId}') && ids.linkDocument ? ids.linkDocument : (byPrefix[seg] ?? randomUUID()))
            .replace('{fieldId}', ids.fields?.[0] ?? randomUUID())
            .replace('{linkId}', ids.links?.[0] ?? randomUUID())
            .replace('{alias}', 'acme-probe')
            .replace('{gid}', randomUUID())
            .replace('{targetType}', 'folder')
            .replace('{targetId}', ids.folders[1] ?? ids.folders[0])
            .replace('{aid}', ids.annotations?.[0] ?? randomUUID())
            .replace('{n}', '1')
            .replace('{kind}', 'normalized_pdf') + queryFor(params, ids);
        const needsBody = !!op.requestBody;
        const body = needsBody ? (bodyFor(opId, ids) ?? {}) : undefined;
        if (needsBody && !bodyFor(opId, ids) && !hasPathId) continue; // nothing tenant-scoped to send
        const headers = { 'If-Match': 'W/"1"', 'Idempotency-Key': randomUUID() };
        const M = method.toUpperCase();

        // 1. globex admin, globex host, acme ids
        if (!PUBLIC.has(opId) && !SELF.has(opId)) {
          const r = await ctx.raw(ctx.globex.session, M, url, body, { headers });
          const name = `globex admin  ${M} ${path}`;
          if (r.status === 501 && r.json?.code === 'NOT_IMPLEMENTED') ctx.check(name, 'warn', '501 NOT_IMPLEMENTED (no lookup, no data)');
          else if (r.status < 400 || r.status >= 500) {
            const leaked = r.status < 400 ? leaks(r.body, ctx) : [];
            if (r.status >= 500) ctx.check(name, false, `${r.status} server error`);
            else if (hasPathId) ctx.check(name, false, `${r.status} with an acme id${leaked.length ? `; leaked ${leaked.length} acme values` : ''}`);
            else if (M !== 'GET') ctx.check(name, false, `${r.status}: request with acme ids accepted`);
            else ctx.check(name, leaked.length === 0, leaked.length ? `200 contains acme data: ${leaked.slice(0, 3).join(', ')}` : '200, no acme data');
          } else if (r.status === 404 || r.status === 401) ctx.check(name, true, String(r.status));
          else ctx.check(name, 'warn', `${r.status} ${r.json?.code ?? ''} (not 404: rejected before the lookup)`);
        }

        // 2. acme admin's session, globex host
        if (path.startsWith('/api/') && !ANONYMOUS.has(opId)) {
          const r = await ctx.raw(ctx.acme.session, M, url, body, { headers, host: ctx.origin('globex') });
          ctx.check(`acme session on globex  ${M} ${path}`, r.status === 401, String(r.status));
        }
      }
    }
  },
};
