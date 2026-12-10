import { defineConfig } from 'vitest/config';

/** Integration tests: need Docker (Testcontainers) or S3_TEST_ENDPOINT. Run with `pnpm test:int`. */
export default defineConfig({
  test: { include: ['src/**/*.int.test.ts'], testTimeout: 60_000, hookTimeout: 180_000 },
});
