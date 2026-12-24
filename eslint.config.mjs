import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-test/**',
      '**/.next/**',
      // D-26: the Admin Dashboard's static export and its copy inside the web app are build output.
      '**/out/**',
      'apps/web/public/admin/**',
      // D-74: the edge function that a build for the owner's server makes from apps/web/front.mjs.
      '**/.netlify/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/next-env.d.ts',
      // Data, not code: the compiled common-password list (D-34, D-36).
      'apps/api/src/admin/common-passwords.list.ts',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports', fixStyle: 'inline-type-imports' }],
      'no-console': 'error',
    },
  },
  {
    // NestJS resolves constructor dependencies at runtime, so injected classes must stay value imports.
    files: ['apps/api/src/**/*.ts'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: { process: 'readonly', console: 'readonly', URL: 'readonly', Buffer: 'readonly' },
    },
    rules: { 'no-console': 'off' },
  },
);
