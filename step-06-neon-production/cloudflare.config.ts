import { bindings, defineConfig } from "cf/config";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
// Importing the entry point (rather than naming it as a string) lets cf type the Worker's exports too.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// cf dev has no real Hyperdrive, so locally the binding connects straight to your dev branch as the
// connector role, the same role production uses. That string is in a git-ignored file written by
// npm run db:connector:password. It holds a password, and cf copies this config into the build
// output, so it is read only in development mode: a build or a deploy never contains it.
function localConnector(mode: string | undefined): string | undefined {
	const file = ".env.connector.step-06-dev";
	if (mode !== "development" || !existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
}

// The Worker's settings and bindings. cf (dev, build, deploy), the Vite plugin and the tests all read this file.
export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-18",
		entrypoint,
		env: {
			// Not secret. "true" lets anyone register an OAuth client (Dynamic Client Registration); keep it
			// "false" unless a client you need cannot use Client ID Metadata Documents.
			ENABLE_DCR: bindings.text("false"),
			// Sign-in data only (users, sessions, companies, roles). Business data never goes here.
			// Apply the auth tables with: npm run db:migrate (local) or npm run db:migrate:remote
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-06-auth",
				id: "864f1656-4664-4f39-a401-840f4edd260f",
			}),
			// Locally these come from .dev.vars; when deployed, set them with cf workers secrets update.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// Business data (sales) in Neon, reached only through Hyperdrive as the app_connector role.
			// Hyperdrive keeps warm, pooled connections next to Neon and holds the password, so the Worker
			// has no connection string of its own. Query caching is off for this config (hyperdrive.json).
			// Created with npm run hyperdrive:create (config "learn-mcp-step-06", branch step-06).
			HYPERDRIVE: bindings.hyperdrive({
				id: "dc74edcf638441eeabfb6d22d7ba0705",
				dev: { connectionString: localConnector(mode) },
			}),
		},
	},
}));
