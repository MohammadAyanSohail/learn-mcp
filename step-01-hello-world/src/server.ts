import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// A factory: every call builds a brand-new server, so nothing from one
// request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      // The model reads this to decide when to call the tool.
      description: "Return a friendly greeting for a person. Use when the user asks you to greet or welcome someone by name.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(100).describe("The name of the person to greet, for example 'Sohail'."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // Hints for the client: this tool changes nothing and talks to no outside system.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Nice to meet you.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description: "Return the current date and time. Use when the user asks what time or date it is, here or in another place.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("IANA timezone name, for example 'Asia/Karachi' or 'Europe/London'. Defaults to UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), time: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      // `??` means "use the right side if the left side is missing".
      const zone = timezone ?? "UTC";

      let time: string;
      try {
        time = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());
      } catch {
        // Intl throws on an unknown timezone. Say how to fix it, so the model can retry.
        return {
          content: [{ type: "text", text: `Unknown timezone "${zone}". Use an IANA name such as "Asia/Karachi".` }],
          isError: true,
        };
      }

      return {
        content: [{ type: "text", text: `${time} (${zone})` }],
        structuredContent: { timezone: zone, time },
      };
    },
  );

  return server;
}
