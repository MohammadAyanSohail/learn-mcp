import { bindings, defineConfig } from "cf/config";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
// Importing the entry point (rather than naming it as a string) lets cf type the Worker's exports too.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// cf dev has no real Hyperdrive, so locally the binding connects straight to your dev branch as the
// connector role, the same role production uses. That string is in a git-ignored file written by
// npm run db:connector:password. It holds a password, and cf copies this config into the build
// output, so it is read only in development mode: a build or a deploy never contains it.
function localConnector(mode: string | undefined, name = "step-08-dev"): string | undefined {
	const file = `.env.connector.${name}`;
	if (mode !== "development" || !existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
}

// The Worker's settings and bindings. cf (dev, build, deploy), the Vite plugin and the tests all read this file.
export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-08",
		compatibilityDate: "2026-12-21",
		entrypoint,
		env: {
			// Not secret. "true" lets anyone register an OAuth client (Dynamic Client Registration); keep it
			// "false" unless a client you need cannot use Client ID Metadata Documents.
			// Workers AI, used only to turn text into vectors (src/embed.ts). Locally it is a remote binding, so
			// cf dev calls the real model; the tests use EMBEDDER=fake and never touch it.
			AI: bindings.ai(),
			// "fake" swaps in the deterministic test embedder. Leave empty in production.
			EMBEDDER: bindings.text(""),
			ENABLE_DCR: bindings.text("false"),
			// Sign-in data only (users, sessions, companies, roles). Business data never goes here.
			// Apply the auth tables with: npm run db:migrate (local) or npm run db:migrate:remote
			AUTH_DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "ee1bf66a-80c9-4951-b4ca-8199655eac9b",
			}),
			// A short-lived copy of each company's settings, under keys that start with the company
			// (org:<orgId>:settings). Neon holds the real values.
			SETTINGS_CACHE: bindings.kv({ id: "54a51d37a4cc4c12854bbedf48774e69" }),
			// Locally these come from .dev.vars; when deployed, set them with cf workers secrets update.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// Business data (sales) in Neon, reached only through Hyperdrive as the app_connector role.
			// Hyperdrive keeps warm, pooled connections next to Neon and holds the password, so the Worker
			// has no connection string of its own. Query caching is off for this config (hyperdrive.json).
			// Created with npm run hyperdrive:create (config "learn-mcp-step-08", branch step-08).
			HYPERDRIVE: bindings.hyperdrive({
				id: "d6b7d3439da14add847c76a831e12de9",
				dev: { connectionString: localConnector(mode) },
			}),
			// The enterprise company's own database: a separate Neon project, same tables and policies,
			// also reached as app_connector with caching off (enterprise/hyperdrive.json). Only
			// src/router.ts picks it. Locally it connects to that project, which holds sample data only.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				// Shared with step 10 (same database and role): the free plan allows 10 Hyperdrive configs.
				id: "83503ee199f749fb95507601bd574bbb",
				dev: { connectionString: localConnector(mode, "enterprise") },
			}),
		},
	},
}));
