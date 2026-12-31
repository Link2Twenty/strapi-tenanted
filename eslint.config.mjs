import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores([
    '**/dist',
    '**/node_modules',
    '**/.yalc',
    '**/.strapi',
    '.yalc-store',
    'website/.astro',
    'playground/.tmp',
    'playground/types/generated',
    'playwright-report',
    'test-results',
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['admin/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: globals.browser },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    files: [
      'server/**/*.ts',
      'playground/**/*.ts',
      'cli/**/*.mts',
      'scripts/**/*.mts',
      'tests/**/*.mts',
      '*.{mjs,ts}',
    ],
    languageOptions: { globals: globals.node },
  },
  {
    // They look at answers and stand-ins, where a type would only repeat what the test checks
    files: ['tests/**/*.mts'],
    rules: { '@typescript-eslint/no-explicit-any': 'off' },
  },
  {
    // The screenshot script also runs code in the browser
    files: ['website/**/*.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
]);
