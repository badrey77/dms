import { defineConfig, devices } from '@playwright/test';

/**
 * Smoke e2e against `vite preview` of the VITE_MOCK=1 build (no backend). Tenants are picked by subdomain:
 * Chromium resolves *.localhost to loopback, so http://acme.localhost:4173 and http://globex.localhost:4173 work.
 * The full-stack e2e (Keycloak, API) is added by the integrator with the compose stack (T0.90).
 */
const PORT = 4173;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://acme.localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm build:mock && pnpm preview:mock',
    url: `http://localhost:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
  },
});
