import { createMcpHandler } from "agents/mcp/server";
import { notifier } from "./notifier";
import { createServer } from "./server";

// Made once, when the Worker starts. We pass the function itself (no
// parentheses), so the handler can call it again for every request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

// Lets tools announce "the resource list changed" to clients that have a listen stream open.
notifier.current = mcpHandler.notify;

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
