import type { Folder, FolderChild, Session } from '../generated/model';

/**
 * Mock tenants, selected from `window.location.hostname` like the real API does from the Host header (D-35):
 *   acme.* / localhost / 127.0.0.1  -> Acme Corp (Alice Martin)
 *   globex.*                         -> Globex Inc (Gina Rossi)
 *   suspended.*                      -> 403 TENANT_SUSPENDED
 *   anything else (e.g. nope.*)      -> 404 TENANT_NOT_FOUND
 */
export interface MockTenant {
  slug: string;
  name: string;
  status: 'active' | 'suspended';
  user: Session['user'];
  rootId: string;
}

export const MOCK_TENANTS: Record<string, MockTenant> = {
  acme: {
    slug: 'acme',
    name: 'Acme Corp',
    status: 'active',
    user: { id: '0190f2a0-0000-7000-8000-00000000a11c', displayName: 'Alice Martin', email: 'alice@acme.test' },
    rootId: '0190f2a0-0000-7000-8000-0000000ac0e1',
  },
  globex: {
    slug: 'globex',
    name: 'Globex Inc',
    status: 'active',
    user: { id: '0190f2a0-0000-7000-8000-000000009172', displayName: 'Gina Rossi', email: 'gina@globex.test' },
    rootId: '0190f2a0-0000-7000-8000-0000000910be',
  },
  suspended: {
    slug: 'suspended',
    name: 'Suspended Ltd',
    status: 'suspended',
    user: { id: '0190f2a0-0000-7000-8000-000000005005', displayName: 'Sam Suspended', email: 'sam@suspended.test' },
    rootId: '0190f2a0-0000-7000-8000-00000005a5e0',
  },
};

const DEFAULT_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** Returns the tenant for a hostname, or null when the "API" would answer TENANT_NOT_FOUND. */
export function resolveMockTenant(hostname: string): MockTenant | null {
  if (DEFAULT_HOSTS.has(hostname)) return MOCK_TENANTS.acme ?? null;
  const label = hostname.split('.')[0] ?? '';
  return MOCK_TENANTS[label] ?? null;
}

const CREATED = '2026-12-01T09:00:00.000Z';

/** Phase 1 seeds "everyone: Owner on Root" (D-31): every right, in bit order (D-16). */
export const OWNER_RIGHTS: Folder['rights'] = [
  'readMeta',
  'readContent',
  'download',
  'annotate',
  'editMeta',
  'editContent',
  'create',
  'delete',
  'manageAcl',
  'viewUnredacted',
  'redact',
  'startWorkflow',
  'manageRecords',
];

export interface MockFolderNode extends Folder {
  children: FolderChild[];
}

/** Builds the folder store for a tenant. Phase 0 seed: an empty root named after the tenant. */
export function buildFolderStore(tenant: MockTenant, sample = false): Map<string, MockFolderNode> {
  const store = new Map<string, MockFolderNode>();
  const root: MockFolderNode = { id: tenant.rootId, name: tenant.name, parentId: null, path: '/', createdAt: CREATED, rights: OWNER_RIGHTS, rowVersion: 0, children: [] };
  store.set(root.id, root);
  if (!sample) return store;

  // Optional richer data set (localStorage `dms.mock.sample=1`) to exercise the tree and breadcrumbs.
  let n = 0;
  const add = (parent: MockFolderNode, name: string): MockFolderNode => {
    n++;
    const id = `${tenant.rootId.slice(0, 24)}${String(n).padStart(12, '0')}`;
    const node: MockFolderNode = {
      id,
      name,
      parentId: parent.id,
      path: `${parent.path === '/' ? '' : parent.path}/${name}`,
      createdAt: CREATED,
      rights: OWNER_RIGHTS,
      rowVersion: 0,
      children: [],
    };
    store.set(id, node);
    parent.children.push({ kind: 'folder', id, name, updatedAt: CREATED, rights: OWNER_RIGHTS });
    return node;
  };
  const finance = add(root, 'Finance');
  const invoices = add(finance, 'Invoices');
  add(invoices, '2025');
  add(invoices, '2026');
  add(finance, 'Purchase orders');
  add(root, 'HR');
  add(root, 'Legal');
  return store;
}

export function ancestorsOf(store: Map<string, MockFolderNode>, folder: MockFolderNode): Folder[] {
  const chain: Folder[] = [];
  let parentId = folder.parentId;
  while (parentId) {
    const parent = store.get(parentId);
    if (!parent) break;
    const { children: _c, ...plain } = parent;
    chain.unshift(plain);
    parentId = parent.parentId;
  }
  return chain;
}
