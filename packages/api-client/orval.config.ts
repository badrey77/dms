import { defineConfig } from 'orval';

/**
 * Generated from the committed contract `packages/contracts/openapi.json` (D-12), which `pnpm openapi:gen`
 * emits from the API's Zod DTOs. Regenerate with `pnpm --filter @dms/api-client api:gen`.
 */
const INPUT = '../contracts/openapi.json';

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
