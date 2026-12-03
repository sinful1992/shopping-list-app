/** mcp/ is its own package: the app's root jest (React Native preset) ignores this folder. */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: { strict: true, esModuleInterop: true, isolatedModules: true, types: ['node', 'jest'] } }] },
  collectCoverageFrom: ['src/**/*.ts', '!src/**/__tests__/**'],
};
