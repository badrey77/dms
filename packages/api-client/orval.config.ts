import { defineConfig } from 'orval';

/**
 * Phase 0: generated from the hand-authored stand-in `openapi.phase0.yaml`.
 * Integration (T0.42 / D-12): repoint INPUT to '../contracts/openapi.json' once CORE commits it,
 * run `pnpm --filter @dms/api-client api:gen`, and delete openapi.phase0.yaml.
 */
const INPUT = './openapi.phase0.yaml';

export default defineConfig({
  dms: {
    input: { target: INPUT },
    output: {
      mode: 'tags-split',
      target: './src/generated/endpoints',
      schemas: './src/generated/model',
      client: 'react-query',
      httpClient: 'axios',
      mock: { type: 'msw', delay: false },
      clean: true,
      prettier: false,
      override: {
        mutator: { path: './src/http/fetcher.ts', name: 'apiFetch' },
        query: { useQuery: true, useInfinite: false, signal: true },
      },
    },
  },
  dmsZod: {
    input: { target: INPUT },
    output: {
      mode: 'tags-split',
      target: './src/generated/zod',
      client: 'zod',
      fileExtension: '.zod.ts',
      clean: true,
      prettier: false,
    },
  },
});
