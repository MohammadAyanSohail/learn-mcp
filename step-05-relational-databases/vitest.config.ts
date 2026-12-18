import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defineConfig } from "vitest/config";

// The tests run against real Postgres: a throwaway database on your dev branch, named here and
// created and dropped by test/global-setup.ts. The dev branch connection string comes from .dev.vars.
const devUrl = (existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {}).DATABASE_URL;
if (!devUrl) throw new Error("Set DATABASE_URL in .dev.vars to your step-05-dev Neon branch before running the tests.");
const testDatabaseName = `test_${randomBytes(6).toString("hex")}`;
const testUrl = new URL(devUrl);
testUrl.pathname = `/${testDatabaseName}`;
process.env.TEST_ADMIN_DATABASE_URL = devUrl;
process.env.TEST_DATABASE_NAME = testDatabaseName;
process.env.TEST_DATABASE_URL = testUrl.toString();

// Run the tests inside Cloudflare's own runtime, using the same settings as the real Worker.
export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      // Read the same cloudflare.config.ts as the real Worker.
      config: true,
      // Hand the auth table definitions to the tests, so each run starts with a ready D1 database.
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // Test values, so the tests do not depend on your .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
          DATABASE_URL: testUrl.toString(),
        },
      },
    }),
  ],
  resolve: {
    // Same as vite.config.ts: one copy of Zod for both "zod" and "zod/v4".
    alias: { "zod/v4": "zod" },
  },
  test: {
    globalSetup: ["./test/global-setup.ts"],
    setupFiles: ["./test/apply-migrations.ts"],
    // The first request loads the whole Better Auth bundle, which is slow on a cold start.
    testTimeout: 30_000,
  },
}));
