import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// The bundle would otherwise hold two copies of Zod ("zod" and "zod/v4"), and the Worker
		// crashes at startup with "ZodLazy is not a constructor". Point both names at one copy.
		alias: { "zod/v4": "zod" },
	},
});
