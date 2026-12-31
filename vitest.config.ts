import "dotenv/config";
import { defineConfig } from "vitest/config";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl) {
  throw new Error(
    "TEST_DATABASE_URL must be set to run tests against an isolated database.",
  );
}

export default defineConfig({
  test: {
    env: {
      DATABASE_URL: testDatabaseUrl,
    },
    fileParallelism: false,
  },
});
