/** mcp/ is its own package: the app's root jest (React Native preset) ignores this folder. */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: { strict: true, esModuleInterop: true, types: ['node', 'jest'] } }] },
  collectCoverageFrom: ['src/**/*.ts', '!src/**/__tests__/**'],
};
