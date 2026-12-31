import { defineConfig } from "vitest/config";

// The widget screens, tested in plain Node with sample data: no database or Cloudflare needed.
export default defineConfig({
	oxc: { jsx: { runtime: "automatic" } },
	test: { include: ["widgets/test/**/*.test.tsx"] },
});
