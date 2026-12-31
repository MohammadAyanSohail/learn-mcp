import { createMcpHandler } from "agents/mcp/server";
import { authFor } from "./auth";
import { handleQueue } from "./import-consumer";
import { handlePage, PAGE_PATHS } from "./pages";
import { protectMcp } from "./protect";
import { createServer } from "./server";

// The Durable Object class must be exported from the entry point for Cloudflare to find it.
export { UserState } from "./user-state";
// The same goes for the Workflow class.
export { SalesReport } from "./report-workflow";

// Made once, when the Worker starts. We pass the function itself (no
// parentheses), so the handler can call it again for every request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    // Sign-in, the OAuth endpoints and the discovery documents are Better Auth's job.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) return authFor(env).handler(request);
    // The screens a person sees while connecting.
    if (PAGE_PATHS.has(pathname)) return handlePage(request, env);
    // MCP itself, only with a valid token. A CORS preflight (OPTIONS) never carries one.
    if (pathname === "/mcp" && request.method !== "OPTIONS") return protectMcp(request, env, mcpHandler);
    return mcpHandler(request, env, ctx);
  },
  // Messages from the import queue and its dead-letter queue (src/import-consumer.ts).
  queue: (batch, env) => handleQueue(batch, env),
} satisfies ExportedHandler<Env>;
