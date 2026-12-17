/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/**
 * Platform console (http://platform.localhost:5174 in dev). `/platform` is proxied to the API with the Host header
 * preserved (the API serves `/platform/v1` on the platform host only). `pnpm dev:mock` runs everything on MSW.
 */
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  const mock = env.VITE_MOCK === '1';
  const api = env.DMS_API_URL ?? 'http://localhost:3000';
  const proxy = mock ? undefined : { '/platform': { target: api, changeOrigin: false, xfwd: true } };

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
    server: { port: 5174, strictPort: true, allowedHosts: ['.localhost'], proxy },
    preview: { port: 4174, allowedHosts: ['.localhost'] },
    build: { sourcemap: true, target: 'es2022' },
    test: {
      environment: 'jsdom',
      environmentOptions: { jsdom: { url: 'http://platform.localhost:3000/' } },
      setupFiles: ['./vitest.setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      css: false,
    },
  };
});
