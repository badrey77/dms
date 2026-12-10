import { defineConfig, devices } from '@playwright/test';

/**
 * Demo scripts (`pnpm demo:verify <phase>`) against the running compose stack on http://*.localhost:<DMS_EDGE_PORT>
 * (default 8080). No web server is started: bring the stack up with `pnpm demo:phase<N>` first.
 * Chromium resolves *.localhost to loopback and accepts Keycloak's Secure cookies there.
 */
export default defineConfig({
  testDir: './e2e/demo',
  testMatch: process.env.DMS_DEMO_PHASE ? `phase${process.env.DMS_DEMO_PHASE}.demo.ts` : '*.demo.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['github'], ['html', { open: 'never', outputFolder: 'playwright-report-demo' }]] : 'list',
  outputDir: 'test-results-demo',
  use: { trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
