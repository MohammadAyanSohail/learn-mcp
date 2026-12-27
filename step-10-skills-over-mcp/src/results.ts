import type { ServerContext } from "@modelcontextprotocol/server";
import { tenantOf } from "./tenant";

// The shapes every tool answers with.

// A tool result with a short text summary plus machine-readable data.
export function ok(text: string, data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

// A tool error the model can read and act on, instead of a thrown exception.
export function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

// Wraps a tool handler so an unexpected failure (for example Neon being briefly unreachable)
// becomes a readable tool error instead of a crash. Like a Python try/except around each tool.
export function guard<A, R>(
  handler: (args: A, ctx: ServerContext) => Promise<R>,
): (args: A, ctx: ServerContext) => Promise<R | ReturnType<typeof fail>> {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      // Log the error code only (for example 23505 or 42501), never the message: a Postgres message
      // can quote row values ("Key (org_id, order_id)=(...)"), and logs must not hold business rows.
      const code = (error as { code?: unknown }).code;
      const { orgId, requestId } = tenantOf(ctx);
      console.error("tool failed", { orgId, requestId, code: typeof code === "string" ? code : "unknown", name: (error as Error).name });
      return fail("The database had a temporary problem and nothing was changed. Try the same call again in a moment.");
    }
  };
}
