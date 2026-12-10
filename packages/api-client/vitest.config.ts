import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://acme.localhost:3000/' } },
    include: ['src/**/*.test.ts'],
  },
});
