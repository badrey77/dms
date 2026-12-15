/** Architecture rules (D-05, D-30). Extend as contexts are added. */
module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'domain-is-pure',
      comment: '@dms/domain has no I/O and depends on no other workspace package',
      severity: 'error',
      from: { path: '^packages/domain/' },
      to: { path: '^(packages/(?!domain/)|apps/)' },
    },
    {
      name: 'packages-never-import-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'frontend-no-backend',
      comment: 'web/console/ui talk to the API only through @dms/api-client',
      severity: 'error',
      from: { path: '^(apps/(web|console)|packages/(ui|viewer-core|api-client))/' },
      to: { path: '^(apps/(api|worker)|packages/(core|db|storage|queue|events|search|auth|connectors|testing))/' },
    },
    {
      name: 'platform-tx-only-from-tenancy',
      comment: 'Db.platformTx bypasses RLS: only packages/core/src/tenancy may import it (D-33)',
      severity: 'error',
      from: { path: '^(apps|packages)/', pathNot: '^packages/(core/src/tenancy|db)/' },
      to: { path: '^packages/db/(src|dist)/platform' },
    },
    {
      name: 'relay-tx-only-from-events',
      comment: 'RelayDb (dms_relay) bypasses RLS: only the outbox relay (@dms/events) and the worker wiring may import it (D-33, D-34)',
      severity: 'error',
      from: { path: '^(apps|packages)/', pathNot: '^(packages/(events|db)|apps/worker)/' },
      to: { path: '^packages/db/(src|dist)/relay' },
    },
    {
      name: 'no-raw-pg-connections',
      comment: 'Queries run only inside Db.tx / Db.platformTx (D-33); apps and core never open pg connections',
      severity: 'error',
      from: { path: '^(apps/(api|worker)|packages/(core|auth))/' },
      to: { path: '(^|/)node_modules/pg/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    // Build output, including the mock build that the Playwright e2e run makes (apps/web/mock-dist).
    exclude: { path: '(^|/)(mock-)?dist/' },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    // Resolve workspace packages to their sources (the "@dms/source" export condition), so rules see src paths.
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['@dms/source', 'import', 'require', 'node', 'default'],
      extensions: ['.ts', '.js', '.mjs', '.cjs', '.json'],
    },
  },
};
