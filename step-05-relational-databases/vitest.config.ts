import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Run the tests inside Cloudflare's own runtime, using the same settings as the real Worker.
export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Hand the auth table definitions to the tests, so each run starts with a ready D1 database.
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // Test values, so the tests do not depend on your .dev.vars.
          BETTER_AUTH_SECRET: "test-only-secret-0123456789abcdef0123456789abcdef",
          BETTER_AUTH_URL: "http://localhost:8787",
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/apply-migrations.ts"],
    // The first request loads the whole Better Auth bundle, which is slow on a cold start.
    testTimeout: 30_000,
  },
}));
