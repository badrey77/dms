// Opt-in for the apps that render the interface (apps/web, apps/console, packages/ui): no physical direction utilities
// in class strings, so the interface mirrors in right-to-left languages. See docs/planning/arabic-rtl-interfaces.md.
// Usage: `import react from '@dms/eslint-config/react'; import rtl from '@dms/eslint-config/rtl'; export default [...react, ...rtl];`
import dmsPlugin from './logical-css.js';

export default [
  {
    files: ['**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', '**/e2e/**', '**/*.stories.tsx'],
    plugins: { dms: dmsPlugin },
    rules: { 'dms/logical-css': 'error' },
  },
];
