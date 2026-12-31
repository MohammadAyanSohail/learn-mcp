import { bindings, defineConfig, exports, triggers } from "cf/config";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
// Importing the entry point (rather than naming it as a string) lets cf type the Worker's exports too.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import type { ImportMessage } from "./src/imports.ts";

// The step number is in the names so that a later step's Worker never takes this step's messages.
const IMPORTS = "learn-mcp-step-13-order-imports";

// cf dev has no real Hyperdrive, so locally the binding connects straight to your dev branch as the
// connector role, the same role production uses. That string is in a git-ignored file written by
// npm run db:connector:password. It holds a password, and cf copies this config into the build
// output, so it is read only in development mode: a build or a deploy never contains it.
function localConnector(mode: string | undefined, name = "step-13-dev"): string | undefined {
	const file = `.env.connector.${name}`;
	if (mode !== "development" || !existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8")).DATABASE_URL;
}

// The Worker's settings and bindings. cf (dev, build, deploy), the Vite plugin and the tests all read this file.
export default defineConfig(({ mode }) => ({
	worker: {
		name: "learn-mcp-step-13",
		compatibilityDate: "2026-12-30",
		entrypoint,
		// UserState is a Durable Object class this Worker exports: one object per name, each with its own
		// SQLite storage. This entry is what creates it on the first deploy.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
			// The durable job behind start_sales_report (src/report-workflow.ts). Deploy creates it.
			SalesReport: exports.workflow({ name: "learn-mcp-step-13-sales-report" }),
		},
		// The consumer side: Cloudflare calls this Worker's queue() handler with these.
		triggers: [
			triggers.queue({
				name: IMPORTS,
				maxBatchSize: 5, // up to 5 messages (250 rows) per call
				maxBatchTimeout: 2, // ...or whatever arrived within 2 seconds
				maxConcurrency: 1, // one consumer at a time: gentle on Neon
				maxRetries: 3, // after 3 retries the message moves to the dead-letter queue
				retryDelay: 30, // seconds, so a short database problem has time to pass
				deadLetterQueue: `${IMPORTS}-dlq`,
			}),
			// Its own consumer marks the rows failed. Without one, messages are deleted after a few days.
			triggers.queue({ name: `${IMPORTS}-dlq`, maxBatchSize: 5, maxBatchTimeout: 2, maxRetries: 10, retryDelay: 300 }),
		],
		env: {
			// The producer side: bulk_import_orders sends to the queue through this.
			IMPORT_QUEUE: bindings.queue<ImportMessage>({ name: IMPORTS }),
			// Draft orders and write limits, one object per company and user (src/user-state.ts).
			USER_STATE: bindings.durableObject({ worker: "learn-mcp-step-13", exportName: "UserState" }),
			// start_sales_report creates runs through this, and approve_report sends them events.
			SALES_REPORT: bindings.workflow({ name: "learn-mcp-step-13-sales-report", worker: "learn-mcp-step-13", exportName: "SalesReport" }),
			// How long a built report waits for an admin before it expires. Set "5 minutes" to try that.
			APPROVAL_TIMEOUT: bindings.text("7 days"),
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
				name: "learn-mcp-step-13-auth",
				id: "0c30f681-7681-4047-8dc5-4d43f7375705",
			}),
			// A short-lived copy of each company's settings, under keys that start with the company
			// (org:<orgId>:settings). Neon holds the real values.
			SETTINGS_CACHE: bindings.kv({ id: "f62a587aad4b46608658ac3a71221df4" }),
			// Locally these come from .dev.vars; when deployed, set them with cf workers secrets update.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// Business data (sales) in Neon, reached only through Hyperdrive as the app_connector role.
			// Hyperdrive keeps warm, pooled connections next to Neon and holds the password, so the Worker
			// has no connection string of its own. Query caching is off for this config (hyperdrive.json).
			// Created with npm run hyperdrive:create (config "learn-mcp-step-13", branch step-13).
			HYPERDRIVE: bindings.hyperdrive({
				id: "4292fc7024704a7099ac01d553ac2077",
				dev: { connectionString: localConnector(mode) },
			}),
			// The enterprise company's own database: a separate Neon project, same tables and policies,
			// also reached as app_connector with caching off (enterprise/hyperdrive.json). Only
			// src/router.ts picks it. Locally it connects to that project, which holds sample data only.
			// The free plan allows 10 Hyperdrive configs, so this step reuses
			// "learn-mcp-step-10-enterprise": the same database, role and settings.
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "83503ee199f749fb95507601bd574bbb",
				dev: { connectionString: localConnector(mode, "enterprise") },
			}),
		},
	},
}));
