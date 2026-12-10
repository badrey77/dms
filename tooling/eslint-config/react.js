// Flat ESLint config for browser/React packages (apps/web, apps/console, packages/ui, packages/api-client).
// Usage in a package's eslint.config.mjs: `export { default } from '@dms/eslint-config/react';`
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import base from './index.js';

export default [
  ...base,
  {
    ignores: [
      '**/storybook-dist/**',
      '**/mock-dist/**',
      '**/playwright-report/**',
      '**/test-results/**',
      '**/src/generated/**',
      '**/public/mockServiceWorker.js',
    ],
  },
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ['**/*.{ts,tsx,jsx}'],
    plugins: { 'react-hooks': reactHooks, 'jsx-a11y': jsxA11y },
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: {
      ...reactHooks.configs.recommended.rules,
      ...jsxA11y.flatConfigs.recommended.rules,
    },
  },
];
