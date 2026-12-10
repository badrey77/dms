import { defineConfig } from 'vitest/config';

// T1.01: @dms/domain keeps ≥ 95 % coverage (statements, branches, functions, lines).
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/index.ts'],
      reporter: ['text-summary'],
      thresholds: { statements: 95, branches: 95, functions: 95, lines: 95 },
    },
  },
});
