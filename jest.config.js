module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: ['**/*.test.ts'],
  // No unit test may reach AWS (test/no-aws.ts)
  setupFiles: ['<rootDir>/test/no-aws.ts'],
  transform: {
    '^.+\\.tsx?$': 'ts-jest'
  }
};
