import { http, HttpResponse, type HttpHandler } from 'msw';
import type { AclEntry, IngestJobPage, Principal, PrincipalType, ResourceAcl, Role } from '../generated/model';
import {
  normalizeRights,
  presetOf,
  type CreateRoleRequest,
  type PutAclRequest,
  type Right,
  type TrashedDocument,
  type UpdateRoleRequest,
} from '../phase2/types';
import { problem, storage } from './common';
import { permissionsOf, principalKey, principalName, toAdminUser, withUserCounts, type StoredEntry } from './identity';
import { aclDenied, ctx, docBody, docCtx, folderRights, notFoundDoc, notFoundFolder, type Ctx } from './phase1';
import {
  addActivity,
  aclSourceOf,
  bumpDoc,
  etagOf,
  newId,
  rightsFor,
  rightsForKeys,
  setAcl,
  type MockDoc,
  type MockWorld,
} from './world';

/**
 * Phase 2 mock routes (T2.04–T2.06 CORE, T2.20 PIPE), following the shapes in `../phase2/types.ts` and the
 * assumptions in docs/planning/phase2-interfaces.md §12.
 */

type Kind = 'folder' | 'document';
const kindOf = (segment: string): Kind => (segment === 'folders' ? 'folder' : 'document');

const conflict = (code: string, title: string, detail?: string) => problem(409, code, title, detail);
const forbidden = (permission: string) =>
  problem(403, 'PERMISSION_REQUIRED', 'Permission required', `This needs the ${permission} permission.`, { permission });

function checkIfMatch(request: Request, version: number, required = false): Response | null {
  const header = request.headers.get('If-Match');
  if (!header) return required ? problem(428, 'PRECONDITION_REQUIRED', 'If-Match header required') : null;
  if (header.trim() !== '*' && !header.split(',').some((h) => h.trim() === etagOf(version))) {
    return problem(412, 'VERSION_CONFLICT', 'The resource changed (ETag mismatch)', 'Someone else changed this item. Reload it and try again.');
  }
  return null;
}

/** Resource lookup for ACL / move / trash routes: 404 when missing or invisible. */
function resource(c: Ctx, kind: Kind, id: string): { rights: Right[]; name: string } | Response {
  if (kind === 'folder') {
    const node = c.world.folders.get(id);
    const rights = node ? folderRights(c, id) : null;
    return node && rights ? { rights, name: node.name } : notFoundFolder();
  }
  const md = c.world.documents.get(id);
  if (!md || md.doc.status === 'trashed') return notFoundDoc();
  const rights = rightsFor(c.world, c.me, 'document', id);
  return rights.includes('readMeta') ? { rights, name: md.doc.name } : notFoundDoc();
}

export function toPrincipal(world: MockWorld, type: PrincipalType, id: string | null): Principal {
  const p: Principal = { type, id: type === 'everyone' ? null : id, displayName: principalName(world.dir, type, id), secondary: null, status: null };
  if (type === 'user') {
    const u = world.dir.users.find((x) => x.user.id === id);
    p.secondary = u?.user.email ?? null;
    p.status = u ? (u.status === 'disabled' ? 'disabled' : 'active') : null;
  }
  if (type === 'role') p.secondary = world.dir.roles.find((r) => r.id === id)?.key ?? null;
  if (type === 'group') p.secondary = 'idp';
  return p;
}

export function aclBody(world: MockWorld, kind: Kind, id: string, callerRights: Right[]): ResourceAcl {
  const source = aclSourceOf(world, kind, id);
  const inherited = source !== id;
  const fromNode = inherited && source ? world.folders.get(source) : undefined;
  const name = kind === 'folder' ? (world.folders.get(id)?.name ?? '') : (world.documents.get(id)?.doc.name ?? '');
  return {
    resource: { type: kind, id, name },
    aclId: (source && world.aclIds.get(source)) ?? 'none',
    aclName: null,
    inherited,
    // CORE: set only while inheriting (null on the root and on an own ACL).
    inheritedFrom: fromNode ? { type: 'folder', id: fromNode.id, name: fromNode.name } : null,
    entries: (source ? (world.acls.get(source) ?? []) : []).map((e): AclEntry => {
      const rights = normalizeRights(e.rights);
      return { principal: toPrincipal(world, e.type, e.id), rights, preset: presetOf(rights) };
    }),
    rights: callerRights,
    rowVersion: world.aclVersions.get(id) ?? 1,
  };
}

const aclResponse = (world: MockWorld, kind: Kind, id: string, callerRights: Right[]) =>
  HttpResponse.json(aclBody(world, kind, id, callerRights), { headers: { ETag: etagOf(world.aclVersions.get(id) ?? 1) } });

function isDescendant(world: MockWorld, folderId: string, ancestorId: string): boolean {
  let cur: string | null | undefined = folderId;
  while (cur) {
    if (cur === ancestorId) return true;
    cur = world.folders.get(cur)?.parentId;
  }
  return false;
}

function repath(world: MockWorld, folderId: string) {
  const node = world.folders.get(folderId);
  const parent = node?.parentId ? world.folders.get(node.parentId) : undefined;
  if (!node || !parent) return;
  node.path = `${parent.path === '/' ? '' : parent.path}/${node.name}`;
  for (const child of node.children) if (child.kind === 'folder') repath(world, child.id);
}

function hasPermission(c: Ctx, permission: string) {
  return permissionsOf(c.world.dir, c.me).includes(permission);
}

function trashedItem(world: MockWorld, md: MockDoc, rights: Right[]): TrashedDocument {
  return {
    ...docBody(md, rights),
    kind: 'document',
    trashedAt: md.trash?.at ?? md.doc.updatedAt,
    trashedBy: md.trash?.by ?? md.doc.createdBy,
    folderPath: world.folders.get(md.doc.folderId)?.path ?? '',
  };
}

const page = <T>(items: T[]) => ({ items, nextCursor: null });

export const phase2Handlers: HttpHandler[] = [
  /* -------------------------------------------------------------- principals */
  http.get('*/api/v1/principals', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const q = (new URL(request.url).searchParams.get('q') ?? '').trim().toLowerCase();
    const { dir } = c.world;
    const all: Principal[] = [
      ...dir.users.filter((u) => u.status !== 'disabled').map((u) => toPrincipal(c.world, 'user', u.user.id)),
      ...dir.groups.map((g) => toPrincipal(c.world, 'group', g.id)),
      ...dir.roles.map((r) => toPrincipal(c.world, 'role', r.id)),
      toPrincipal(c.world, 'everyone', null),
    ];
    const items = all.filter((p) => !q || p.displayName.toLowerCase().includes(q) || (p.secondary ?? '').toLowerCase().includes(q));
    return HttpResponse.json({ items: items.slice(0, 20) });
  }),

  /* -------------------------------------------------------------- ACL */
  http.get('*/api/v1/:kind/:id/acl', ({ request, params }) => {
    const kind = kindOf(String(params.kind));
    const c = ctx(request);
    if (c instanceof Response) return c;
    const r = resource(c, kind, String(params.id));
    if (r instanceof Response) return r;
    return aclResponse(c.world, kind, String(params.id), r.rights);
  }),

  http.put('*/api/v1/:kind/:id/acl', async ({ request, params }) => {
    const kind = kindOf(String(params.kind));
    const id = String(params.id);
    const c = ctx(request);
    if (c instanceof Response) return c;
    const r = resource(c, kind, id);
    if (r instanceof Response) return r;
    if (!r.rights.includes('manageAcl')) return aclDenied();
    const pre = checkIfMatch(request, c.world.aclVersions.get(id) ?? 1, true);
    if (pre) return pre;
    const body = (await request.json()) as PutAclRequest;
    if (body.inherit) {
      if (kind === 'folder' && id === c.tenant.rootId) return conflict('CONFLICT', 'The root folder cannot inherit permissions');
      setAcl(c.world, id, null);
    } else {
      const entries: StoredEntry[] = [];
      const seen = new Set<string>();
      for (const e of body.entries ?? []) {
        const key = principalKey(e.principalType, e.principalId ?? null);
        if (seen.has(key)) continue;
        seen.add(key);
        const rights = normalizeRights(e.rights);
        if (rights.length === 0) continue;
        // Any right implies READ_META (you cannot act on what you cannot see).
        entries.push({ type: e.principalType, id: e.principalType === 'everyone' ? null : (e.principalId ?? null), rights: normalizeRights(['readMeta', ...rights]) });
      }
      // CORE lock-out guard: someone must keep manageAcl.
      if (body.entries && !entries.some((e) => e.rights.includes('manageAcl'))) {
        return problem(400, 'VALIDATION_FAILED', 'At least one entry must keep "Change permissions"', 'Otherwise nobody could change these permissions again.');
      }
      // `{inherit: false}` without entries breaks inheritance by copying the inherited entries.
      setAcl(c.world, id, body.entries ? entries : [...(c.world.acls.get(aclSourceOf(c.world, kind, id) ?? '') ?? [])]);
    }
    if (kind === 'document') {
      const md = c.world.documents.get(id)!;
      addActivity(c.world, md, 'acl.changed', c.user, null, { inherit: !!body.inherit });
    }
    return aclResponse(c.world, kind, id, rightsFor(c.world, c.me, kind, id));
  }),

  http.get('*/api/v1/:kind/:id/effective-rights', ({ request, params }) => {
    const kind = kindOf(String(params.kind));
    const id = String(params.id);
    const c = ctx(request);
    if (c instanceof Response) return c;
    const r = resource(c, kind, id);
    if (r instanceof Response) return r;
    const url = new URL(request.url);
    const type = (url.searchParams.get('principalType') ?? 'user') as PrincipalType;
    const pid = url.searchParams.get('principalId');
    if (!url.searchParams.get('principalType')) {
      return HttpResponse.json({ principal: toPrincipal(c.world, 'user', c.user.id), rights: r.rights, aclRights: r.rights });
    }
    let keys: Set<string>;
    if (type === 'user') {
      const u = c.world.dir.users.find((x) => x.user.id === pid);
      if (!u) return problem(404, 'NOT_FOUND', 'Principal not found');
      keys = new Set([`user:${u.user.id}`, ...u.groups.map((g) => `group:${g}`), ...u.roles.map((x) => `role:${x}`), 'everyone:']);
    } else {
      keys = new Set([principalKey(type, pid), 'everyone:']);
    }
    if (!r.rights.includes('manageAcl')) return aclDenied();
    const rights = rightsForKeys(c.world, keys, kind, id, pid ?? undefined);
    return HttpResponse.json({ principal: toPrincipal(c.world, type, pid), rights, aclRights: rights });
  }),

  /* -------------------------------------------------------------- move */
  http.post('*/api/v1/:kind/:id/move', async ({ request, params }) => {
    const kind = kindOf(String(params.kind));
    const id = String(params.id);
    const c = ctx(request);
    if (c instanceof Response) return c;
    const r = resource(c, kind, id);
    if (r instanceof Response) return r;
    const { targetFolderId } = (await request.json()) as { targetFolderId: string };
    const target = c.world.folders.get(targetFolderId);
    const targetRights = target ? folderRights(c, targetFolderId) : null;
    if (!target || !targetRights) return notFoundFolder();
    if (!r.rights.includes('editMeta') || !targetRights.includes('create')) return aclDenied();
    const now = new Date().toISOString();

    if (kind === 'document') {
      const md = c.world.documents.get(id)!;
      const pre = checkIfMatch(request, md.rowVersion);
      if (pre) return pre;
      if (md.doc.lock && md.doc.lock.lockedBy.id !== c.user.id) {
        return conflict('DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`);
      }
      if (md.doc.legalHold) return conflict('LEGAL_HOLD_ACTIVE', 'Document is under legal hold');
      if (md.doc.folderId !== targetFolderId) {
        const from = c.world.folders.get(md.doc.folderId);
        md.doc.folderId = targetFolderId;
        bumpDoc(md);
        addActivity(c.world, md, 'document.moved', c.user, null, { name: md.doc.name, from: from?.id ?? null, to: target.id, toName: target.name });
      }
      return HttpResponse.json(docBody(md, rightsFor(c.world, c.me, 'document', id)), { headers: { ETag: etagOf(md.rowVersion) } });
    }

    const node = c.world.folders.get(id)!;
    const version = c.world.folderVersions.get(id) ?? 1;
    const pre = checkIfMatch(request, version);
    if (pre) return pre;
    if (!node.parentId) return conflict('INVALID_MOVE', 'The root folder cannot be moved');
    if (isDescendant(c.world, targetFolderId, id)) return conflict('INVALID_MOVE', 'A folder cannot be moved into itself or one of its subfolders');
    if (node.parentId !== targetFolderId) {
      if (target.children.some((ch) => ch.kind === 'folder' && ch.name.localeCompare(node.name, undefined, { sensitivity: 'base' }) === 0)) {
        return conflict('NAME_CONFLICT', 'An item with this name already exists');
      }
      const oldParent = c.world.folders.get(node.parentId);
      const entry = oldParent?.children.find((ch) => ch.id === id);
      if (oldParent) oldParent.children = oldParent.children.filter((ch) => ch.id !== id);
      target.children.push(entry ? { ...entry, updatedAt: now } : { kind: 'folder', id, name: node.name, updatedAt: now, rights: [] });
      node.parentId = targetFolderId;
      repath(c.world, id);
      c.world.folderVersions.set(id, version + 1);
    }
    const { children: _c, ...plain } = node;
    return HttpResponse.json({ ...plain, rights: rightsFor(c.world, c.me, 'folder', id) }, { headers: { ETag: etagOf(c.world.folderVersions.get(id) ?? 1) } });
  }),

  /* -------------------------------------------------------------- trash / restore */
  http.delete('*/api/v1/documents/:id', ({ request, params }) => {
    const c = docCtx(request, params.id, 'delete');
    if (c instanceof Response) return c;
    const { md } = c;
    const pre = checkIfMatch(request, md.rowVersion);
    if (pre) return pre;
    if (md.doc.lock && md.doc.lock.lockedBy.id !== c.user.id) {
      return conflict('DOCUMENT_LOCKED', 'Document is checked out', `Checked out by ${md.doc.lock.lockedBy.displayName}.`);
    }
    if (md.doc.legalHold) return conflict('LEGAL_HOLD_ACTIVE', 'Document is under legal hold');
    if (md.doc.status === 'captured' || md.doc.status === 'processing') {
      return conflict('INVALID_TRANSITION', 'The document is still being processed');
    }
    md.trash = { at: new Date().toISOString(), by: c.user, previousStatus: md.doc.status };
    md.doc.status = 'trashed';
    md.doc.lock = null;
    bumpDoc(md);
    addActivity(c.world, md, 'document.trashed', c.user, null);
    return HttpResponse.json(docBody(md, rightsFor(c.world, c.me, 'document', md.doc.id)), { headers: { ETag: etagOf(md.rowVersion) } });
  }),

  http.delete('*/api/v1/folders/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const id = String(params.id);
    const r = resource(c, 'folder', id);
    if (r instanceof Response) return r;
    if (!r.rights.includes('delete')) return aclDenied();
    const node = c.world.folders.get(id)!;
    const pre = checkIfMatch(request, c.world.folderVersions.get(id) ?? 1);
    if (pre) return pre;
    if (!node.parentId) return conflict('CONFLICT', 'The root folder cannot be deleted');
    const hasDocs = [...c.world.documents.values()].some((md) => md.doc.folderId === id && md.doc.status !== 'trashed');
    if (node.children.length > 0 || hasDocs) return conflict('FOLDER_NOT_EMPTY', 'Only empty folders can be deleted');
    const parent = c.world.folders.get(node.parentId);
    if (parent) parent.children = parent.children.filter((ch) => ch.id !== id);
    c.world.folders.delete(id);
    return new HttpResponse(null, { status: 204 });
  }),

  http.post('*/api/v1/documents/:id/restore', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const md = c.world.documents.get(String(params.id));
    if (!md || md.doc.status !== 'trashed') return notFoundDoc();
    const rights = rightsFor(c.world, c.me, 'document', md.doc.id);
    if (!rights.includes('readMeta')) return notFoundDoc();
    if (!rights.includes('delete')) return aclDenied();
    if (!c.world.folders.get(md.doc.folderId)) return conflict('CONFLICT', 'The original folder is in the trash or no longer exists');
    md.doc.status = md.trash?.previousStatus ?? 'active';
    md.trash = null;
    bumpDoc(md);
    addActivity(c.world, md, 'document.restored', c.user, null);
    return HttpResponse.json(docBody(md, rights), { headers: { ETag: etagOf(md.rowVersion) } });
  }),

  http.get('*/api/v1/documents', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    if (url.searchParams.get('status') !== 'trashed') return problem(400, 'VALIDATION_FAILED', 'Only status=trashed is supported by the mocks');
    const by = url.searchParams.get('trashedBy');
    if (by && by !== 'me' && by !== c.user.id && !hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const items = [...c.world.documents.values()]
      .filter((md) => md.doc.status === 'trashed' && (!by || md.trash?.by.id === (by === 'me' ? c.user.id : by)))
      .map((md) => ({ md, rights: rightsFor(c.world, c.me, 'document', md.doc.id) }))
      .filter(({ rights }) => rights.includes('readMeta'))
      .map(({ md, rights }) => trashedItem(c.world, md, rights))
      .sort((a, b) => (b.trashedAt ?? '').localeCompare(a.trashedAt ?? ''));
    return HttpResponse.json(page(items));
  }),

  /* -------------------------------------------------------------- identity admin */
  http.get('*/api/v1/users', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const url = new URL(request.url);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const status = url.searchParams.get('status');
    const items = c.world.dir.users
      .filter((u) => !q || `${u.user.displayName} ${u.user.email ?? ''} ${u.username}`.toLowerCase().includes(q))
      .filter((u) => !status || u.status === status)
      .map((u) => toAdminUser(c.world.dir, u))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    return HttpResponse.json(page(items));
  }),

  http.patch('*/api/v1/users/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const u = c.world.dir.users.find((x) => x.user.id === String(params.id));
    if (!u) return problem(404, 'NOT_FOUND', 'User not found');
    const { status } = (await request.json()) as { status?: 'active' | 'disabled' };
    if (status !== 'active' && status !== 'disabled') {
      return problem(422, 'VALIDATION_FAILED', 'The request is invalid', 'status must be active or disabled.');
    }
    if (status === 'disabled' && u.user.id === c.user.id) return conflict('CONFLICT', 'You cannot disable your own account');
    u.status = status;
    return HttpResponse.json(toAdminUser(c.world.dir, u));
  }),

  http.put('*/api/v1/users/:id/roles', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.users')) return forbidden('admin.users');
    const u = c.world.dir.users.find((x) => x.user.id === String(params.id));
    if (!u) return problem(404, 'NOT_FOUND', 'User not found');
    const { roleIds } = (await request.json()) as { roleIds: string[] };
    for (const id of roleIds) {
      if (!c.world.dir.roles.some((r) => r.id === id)) return problem(422, 'VALIDATION_FAILED', 'Unknown role', `No role ${id}.`);
    }
    const adminId = c.world.dir.roles.find((r) => r.key === 'admin')?.id ?? '';
    const otherAdmins = c.world.dir.users.filter((x) => x !== u && x.status === 'active' && x.roles.includes(adminId));
    if (u.roles.includes(adminId) && !roleIds.includes(adminId) && otherAdmins.length === 0) {
      return conflict('CONFLICT', 'The last administrator cannot lose the admin role');
    }
    u.roles = [...new Set(roleIds)];
    return HttpResponse.json(toAdminUser(c.world.dir, u));
  }),

  http.get('*/api/v1/roles', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.roles') && !hasPermission(c, 'admin.users')) return forbidden('admin.roles');
    return HttpResponse.json({ items: withUserCounts(c.world.dir) });
  }),

  http.post('*/api/v1/roles', async ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.roles')) return forbidden('admin.roles');
    const body = (await request.json()) as CreateRoleRequest;
    const key = (body.key ?? '').trim();
    const name = (body.name ?? '').trim();
    if (!/^[a-z][a-z0-9-]{1,39}$/.test(key) || !name) {
      return problem(422, 'VALIDATION_FAILED', 'The request is invalid', 'Check the highlighted fields.', {
        errors: [
          ...(!/^[a-z][a-z0-9-]{1,39}$/.test(key) ? [{ path: 'key', message: 'Use 2–40 lowercase letters, digits or hyphens, starting with a letter.', code: 'invalid_string' }] : []),
          ...(!name ? [{ path: 'name', message: 'Required', code: 'too_small' }] : []),
        ],
      });
    }
    if (c.world.dir.roles.some((r) => r.key === key)) return conflict('NAME_CONFLICT', 'A role with this key already exists');
    const role: Role = { id: newId(c.world), key, name, description: body.description ?? null, system: false, permissions: [...new Set(body.permissions ?? [])], userCount: 0, rowVersion: 1 };
    c.world.dir.roles.push(role);
    return HttpResponse.json(role, { status: 201, headers: { Location: `/api/v1/roles/${role.id}` } });
  }),

  http.patch('*/api/v1/roles/:id', async ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.roles')) return forbidden('admin.roles');
    const role = c.world.dir.roles.find((r) => r.id === String(params.id));
    if (!role) return problem(404, 'NOT_FOUND', 'Role not found');
    const body = (await request.json()) as UpdateRoleRequest;
    // CORE: system roles accept name / description only.
    if (role.system && body.permissions) return conflict('CONFLICT', 'The permissions of a system role cannot change');
    if (body.name !== undefined) {
      if (!body.name.trim()) return problem(422, 'VALIDATION_FAILED', 'The request is invalid', 'Enter a name.', { errors: [{ path: 'name', message: 'Required', code: 'too_small' }] });
      role.name = body.name.trim();
    }
    if (body.description !== undefined) role.description = body.description;
    if (body.permissions) role.permissions = [...new Set(body.permissions)];
    return HttpResponse.json(withUserCounts(c.world.dir).find((r) => r.id === role.id));
  }),

  http.delete('*/api/v1/roles/:id', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    if (!hasPermission(c, 'admin.roles')) return forbidden('admin.roles');
    const role = c.world.dir.roles.find((r) => r.id === String(params.id));
    if (!role) return problem(404, 'NOT_FOUND', 'Role not found');
    if (role.system) return conflict('CONFLICT', 'System roles cannot be deleted');
    c.world.dir.roles = c.world.dir.roles.filter((r) => r.id !== role.id);
    for (const u of c.world.dir.users) u.roles = u.roles.filter((r) => r !== role.id);
    return new HttpResponse(null, { status: 204 });
  }),

  /* -------------------------------------------------------------- ingest operations (PIPE T2.20) */
  http.get('*/api/v1/ingest', ({ request }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const url = new URL(request.url);
    const by = url.searchParams.get('submittedBy');
    const canReadAll = ['ingest.read', 'ingest.admin', 'admin.pipeline'].some((p) => hasPermission(c, p));
    if (by && by !== 'me' && by !== c.user.id && !canReadAll) return forbidden('ingest.read');
    const status = url.searchParams.get('status');
    const items = [...c.world.jobs.values()]
      .map((mj) => mj.job)
      .filter((j) => (by === 'all' ? true : j.submittedBy === (by && by !== 'me' ? by : c.user.id)) && (!status || j.status === status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const body: IngestJobPage = { items, nextCursor: null };
    return HttpResponse.json(body);
  }),

  http.post('*/api/v1/ingest/:id/:action', ({ request, params }) => {
    const c = ctx(request);
    if (c instanceof Response) return c;
    const action = String(params.action);
    if (action !== 'retry' && action !== 'cancel') return problem(404, 'NOT_FOUND', 'Not found');
    const mj = c.world.jobs.get(String(params.id));
    const operator = ['ingest.admin', 'admin.pipeline'].some((p) => hasPermission(c, p));
    if (!mj || (mj.job.submittedBy !== c.user.id && !operator)) return problem(404, 'NOT_FOUND', 'Ingest job not found');
    const { job } = mj;
    if (action === 'cancel') {
      // PIPE T2.20: a second cancel answers the same job; completed → 409 INGEST_NOT_CANCELLABLE.
      if (job.status === 'cancelled') return HttpResponse.json(job);
      if (!job.cancellable) return conflict('INGEST_NOT_CANCELLABLE', 'This ingest job cannot be cancelled');
      job.status = 'cancelled';
      job.cancellable = false;
      job.retryable = false;
      job.updatedAt = new Date().toISOString();
      job.completedAt = job.updatedAt;
      const md = job.documentId ? c.world.documents.get(job.documentId) : undefined;
      if (md && md.doc.status === 'processing') {
        md.doc.status = 'failed';
        md.doc.processingStage = null;
        md.failureReason = 'Cancelled by the uploader';
        bumpDoc(md);
      }
      return HttpResponse.json(job);
    }
    const last = job.errors.at(-1);
    if (job.status !== 'failed' || !job.retryable) return conflict('INGEST_NOT_RETRYABLE', 'This ingest job cannot be retried', 'The failure is permanent.');
    // Re-run from the failed stage (or from the start when nothing was registered yet).
    const from = job.documentId && last?.stage ? Math.max(job.stages.indexOf(last.stage), 0) : 0;
    const stageMs = Number(storage().getItem('dms.mock.stageMs') ?? 700) || 0;
    mj.applied = from;
    mj.createdMs = Date.now() - from * stageMs;
    mj.failWith = null;
    job.status = 'queued';
    job.stage = job.stages[from] ?? null;
    job.failure = null;
    job.retryable = false;
    job.cancellable = true;
    job.completedAt = null;
    job.updatedAt = new Date().toISOString();
    return HttpResponse.json(job, { status: 202, headers: { Location: `/api/v1/ingest/${job.id}` } });
  }),
];


