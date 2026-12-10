import { defineConfig } from 'vitest/config';

// Integration tests apply every migration (several seconds each run on Windows/Docker Desktop).
export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
