/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/**
 * Dev: open http://acme.localhost:5173 (or globex.localhost). `/api`, `/auth` and `/health` are proxied to the
 * API with the Host header preserved, so the API resolves the tenant from the subdomain (D-35).
 * Mocks: `pnpm dev:mock` (or VITE_MOCK=1 pnpm dev) runs everything on MSW, no backend and no proxy.
 */
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  const mock = env.VITE_MOCK === '1';
  const api = env.DMS_API_URL ?? 'http://localhost:3000';
  const proxy = mock
    ? undefined
    : Object.fromEntries(['/api', '/auth', '/health'].map((p) => [p, { target: api, changeOrigin: false, xfwd: true }]));

  /** The MSW service worker script lives in public/ for dev; drop it from non-mock builds. */
  const dropMockWorker: Plugin = {
    name: 'dms-drop-mock-worker',
    apply: 'build',
    closeBundle() {
      if (mock) return;
      rmSync(resolve(process.cwd(), this.environment?.config.build.outDir ?? 'dist', 'mockServiceWorker.js'), { force: true });
    },
  };

  return {
    plugins: [react(), tailwindcss(), dropMockWorker],
    server: { port: 5173, strictPort: true, allowedHosts: ['.localhost'], proxy },
    preview: { port: 4173, allowedHosts: ['.localhost'] },
    build: {
      sourcemap: true,
      target: 'es2022',
      rollupOptions: {
        output: {
          // Long-lived vendor chunks (UI plan budget: initial JS < 250 KB gzip in total).
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (/[\\/](react-aria|react-aria-components|react-stately|@react-aria|@react-stately|@react-types|@internationalized|@swc[\\/]helpers)[\\/]/.test(id))
              return 'vendor-aria';
            if (/[\\/](react|react-dom|scheduler|react-router|@tanstack|i18next|react-i18next)[\\/]/.test(id)) return 'vendor-react';
            return undefined;
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      environmentOptions: { jsdom: { url: 'http://acme.localhost:3000/' } },
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      css: false,
    },
  };
});
