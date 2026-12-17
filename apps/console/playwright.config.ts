import { defineConfig, devices } from '@playwright/test';

/**
 * Console e2e on the VITE_MOCK=1 build (MSW in the browser, no Keycloak, no API): http://platform.localhost:<E2E_PORT>.
 * Chromium resolves *.localhost to loopback. The real sign-in against realm `platform` is covered by the Phase 7 demo
 * (`pnpm demo:verify 7`, apps/web/e2e/demo/phase7.demo.ts).
 */
const PORT = process.env.E2E_PORT ?? '4174';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { actionTimeout: 20_000, baseURL: `http://platform.localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `pnpm build:mock && pnpm exec vite preview --mode mock --outDir mock-dist --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
