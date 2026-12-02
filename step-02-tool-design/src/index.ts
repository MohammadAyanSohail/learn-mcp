import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Made once, when the Worker starts. We pass the function itself (no
// parentheses), so the handler can call it again for every request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
