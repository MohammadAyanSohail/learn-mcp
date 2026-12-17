import type { ServerNotifier } from "@modelcontextprotocol/server";

// A small shared box that holds the handler's notify controls.
// index.ts fills it once at start-up; server.ts reads it after a note is created or deleted.
// (server.ts cannot import index.ts directly: the handler is built from server.ts, so that would be a circle.)
export const notifier: { current?: ServerNotifier } = {};
