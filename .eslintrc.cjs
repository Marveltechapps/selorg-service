/** @type {import('eslint').Linter.Config} */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint'],
  env: {
    node: true,
    es2022: true,
    jest: true,
  },
  ignorePatterns: ['dist/**', 'node_modules/**', 'coverage/**'],
  // The service is a large port. This config exists so `npm run lint` can parse
  // TypeScript with the installed plugin instead of exiting before it starts.
  // Type errors are reported by `npm run typecheck`.
  rules: {},
};
