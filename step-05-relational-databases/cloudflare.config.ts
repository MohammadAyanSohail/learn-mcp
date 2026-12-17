import { bindings, defineConfig } from "cf/config";
// Importing the entry point (rather than naming it as a string) lets cf type the Worker's exports too.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's settings and bindings. cf (dev, build, deploy), the Vite plugin and the tests all read this file.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-17",
		entrypoint,
		env: {
			// Not secret. "true" lets anyone register an OAuth client (Dynamic Client Registration); keep it
			// "false" unless a client you need cannot use Client ID Metadata Documents.
			ENABLE_DCR: bindings.text("false"),
			// Sign-in data only (users, sessions, companies, roles). Business data never goes here.
			// Apply the auth tables with: npm run db:migrate (local) or npm run db:migrate:remote
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-05-auth",
				// TODO: replace with the id of the new learn-mcp-step-05-auth database once it is created.
				id: "345a10e0-882c-431c-bf7a-21404b25e7fd",
			}),
			// Still step 04's notes namespace on purpose: Neon replaces the notes later in step 05.
			NOTES: bindings.kv({
				id: "4f460bc5ab7b450bbd0770ed212bc80f",
			}),
			// Locally these come from .dev.vars; when deployed, set them with cf workers secrets update.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
