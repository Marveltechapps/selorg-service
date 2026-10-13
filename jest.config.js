/**
 * ts-jest was in devDependencies but no config ever selected it, so `npm test` failed on the
 * first `import` in every suite. Kept deliberately minimal: transpile-only (`isolatedModules`
 * comes from tsconfig.json; type errors are the `typecheck` script's job) and scoped to src.
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/*.test.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { diagnostics: false }],
  },
};
