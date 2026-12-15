import base from '@dms/eslint-config';

/**
 * T1.02: `FolderAccess.load` / `DocumentAccessService.load` are the only resource loaders. Outside the
 * repository context (packages/core/src/repository), code must not query repository tables directly: other
 * contexts and the apps go through the repository services, which apply ACLs, overlays and denial audit.
 */
const REPO_TABLES = '/^(folder|document|document_version|document_lock)( as \\w+)?$/';
const repoTableAccess = ['selectFrom', 'updateTable', 'deleteFrom', 'insertInto'].map((fn) => ({
  selector: `CallExpression[callee.property.name='${fn}'][arguments.0.value=${REPO_TABLES}]`,
  message: `Repository tables are read and written only by packages/core/src/repository (use FolderAccess / DocumentAccessService / the repository services; T1.02).`,
}));

export default [
  ...base,
  {
    files: ['apps/*/src/**/*.ts', 'packages/core/src/**/*.ts'],
    // The search indexer is the read-model projection of the repository tables (T5.02): it reads them without rights
    // checks, by design, inside the event's tenant; visibility is re-checked on the live rows at query time.
    ignores: ['**/*.test.ts', 'packages/core/src/repository/**', 'packages/core/src/search/search-indexer.ts'],
    rules: { 'no-restricted-syntax': ['error', ...repoTableAccess] },
  },
];
