// Tests run against a disposable PostgreSQL, never the dev or prod database.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://test:test@localhost:55432/crabs3_test";
process.env.JWT_SECRET ??= "test-jwt-secret";
process.env.ENCRYPTION_KEY ??= "0".repeat(64);
