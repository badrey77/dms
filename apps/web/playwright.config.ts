import { defineConfig, devices } from '@playwright/test';

/**
 * Smoke e2e against `vite preview` of the VITE_MOCK=1 build (no backend). Tenants are picked by subdomain:
 * Chromium resolves *.localhost to loopback, so http://acme.localhost:4173 and http://globex.localhost:4173 work.
 * Set E2E_PORT to use another port. The full-stack e2e (Keycloak, API) is added by the integrator with the compose stack (T0.90).
 */
const PORT = process.env.E2E_PORT ?? '4173';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    actionTimeout: 20_000,
    baseURL: `http://acme.localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // E2E_PORT picks another port when 4173 is taken: `E2E_PORT=4321 pnpm test:e2e`.
    command: `pnpm build:mock && pnpm exec vite preview --mode mock --outDir mock-dist --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
