/// <reference types="vitest/config" />
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/** pdf.js runtime data the viewer loads on demand: standard fonts, CMaps, ICC profiles, wasm decoders. */
const PDFJS_DIRS = ['standard_fonts', 'cmaps', 'iccs', 'wasm'];
const pdfjsRoot = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
const PDFJS_TYPES: Record<string, string> = { '.wasm': 'application/wasm', '.js': 'text/javascript', '.icc': 'application/vnd.iccprofile' };

/**
 * Serves `/pdfjs/<dir>/<file>` from pdfjs-dist in dev and copies those files into the build (`dist/pdfjs/`), so
 * `openPdf` can point pdf.js at same-origin URLs (T3.40). The worker itself is bundled through `?worker`.
 */
function pdfjsAssets(): Plugin {
  const fileFor = (urlPath: string) => {
    const [dir, ...rest] = urlPath.replace(/^\/+/, '').split('/');
    if (!dir || !PDFJS_DIRS.includes(dir) || rest.length !== 1 || !rest[0] || rest[0].startsWith('.')) return null;
    const file = join(pdfjsRoot, dir, rest[0]);
    return file.startsWith(join(pdfjsRoot, dir) + sep) && existsSync(file) ? file : null;
  };
  return {
    name: 'dms-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const file = fileFor(decodeURIComponent((req.url ?? '').split('?')[0] ?? ''));
        if (!file) return next();
        res.setHeader('Content-Type', PDFJS_TYPES[extname(file)] ?? 'application/octet-stream');
        res.setHeader('Content-Length', String(statSync(file).size));
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const dir of PDFJS_DIRS) {
        for (const name of readdirSync(join(pdfjsRoot, dir))) {
          if (name.startsWith('LICENSE')) continue;
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(pdfjsRoot, dir, name)) });
        }
      }
    },
  };
}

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
    plugins: [react(), tailwindcss(), dropMockWorker, pdfjsAssets()],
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
            if (/[\\/]pdfjs-dist[\\/]/.test(id)) return 'vendor-pdfjs';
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
      // Multi-step jsdom flows run close to vitest's 5 s default when turbo runs every package's tests at once.
      testTimeout: 15_000,
      // jsdom flows (pdf viewer find, upload polling) starve when turbo runs every package's tests at once and vitest takes one worker
      // per core: the viewer's passive effects then lag by seconds. Six workers keep the run as fast and the timings honest.
      minWorkers: 1,
      maxWorkers: 6,
    },
  };
});
