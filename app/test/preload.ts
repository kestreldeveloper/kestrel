// Unit-test preload: runs before every test file (and so before src/config.ts reads the environment).
// App code under test must only ever reach the throwaway test database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://localhost/kestrel_test';
process.env.NODE_ENV = 'test';
