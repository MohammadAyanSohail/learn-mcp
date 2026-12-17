// DELIBERATELY BAD. Do not register this in server.ts. It exists only to compare
// against create_note, to show what the model has to work with when design is sloppy.
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "do_note", // vague: do what? create? read? delete? the model cannot tell
    {
      // no description at all, so the model only has the name to go on
      inputSchema: z.object({
        data: z.any(), // anything goes, so the model must guess the shape
        mode: z.string().optional(), // free text: "add"? "new"? "save"? "create"?
      }),
      // no annotations: the client must assume this tool might be destructive
    },
    async ({ data, mode }) => {
      // one tool that both writes and deletes, picked by a guessed string
      if (mode === "delete") {
        await env.NOTES.delete(String(data));
        return { content: [{ type: "text", text: "ok" }] }; // "ok" tells the model nothing
      }
      const id = crypto.randomUUID();
      await env.NOTES.put(`note:${id}`, JSON.stringify(data));
      return { content: [{ type: "text", text: "ok" }] }; // the new id is never returned
    },
  );
}
