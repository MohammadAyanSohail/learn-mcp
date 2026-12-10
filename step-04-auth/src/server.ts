import { env } from "cloudflare:workers";
import { McpServer, ResourceTemplate, type ServerContext } from "@modelcontextprotocol/server";
import { identityOf } from "./identity";
import { noteKey, notePrefix } from "./keys";
import { notifier } from "./notifier";
import { z } from "zod";

// Notes live in Workers KV (the NOTES binding), never in a variable in this file.
// Cloudflare may run many copies of this Worker, and each copy would have its own
// private memory. KV is the one place every copy can read and write.
//
// Python analogy: KV is a dict shared by every copy of your server, stored in the cloud.
// Each note belongs to one user in one company, and keys.ts builds its key. We also copy the title and category into
// the key's metadata, so list_notes can show titles without reading every note.

const CATEGORIES = ["call", "meeting", "follow-up", "other"] as const;

// UUID shape, so a made-up or truncated ID is rejected before we touch KV.
const noteId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, "Must be a note ID from list_notes or create_note.")
  .describe("The note's ID, as returned by list_notes or create_note.");

type Note = {
  id: string;
  title: string;
  body: string;
  category: (typeof CATEGORIES)[number];
  createdAt: string;
};

// Shown in list results: everything except the (possibly long) body.
type NoteSummary = Pick<Note, "id" | "title" | "category" | "createdAt">;

// The shapes of what each tool returns. Declaring them lets clients check the data and
// lets the model know what fields to expect (like a pydantic response model).
const summarySchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.enum(CATEGORIES),
  createdAt: z.string().describe("ISO 8601 date and time the note was created."),
});
const noteSchema = summarySchema.extend({ body: z.string() });

// A tool result with a short text summary plus machine-readable data.
function ok(text: string, data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

// A tool error the model can read and act on, instead of a thrown exception.
function fail(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}

// Wraps a tool handler so an unexpected failure (for example KV being briefly unreachable)
// becomes a readable tool error instead of a crash. Like a Python try/except around each tool.
function guard<A, R>(
  handler: (args: A, ctx: ServerContext) => Promise<R>,
): (args: A, ctx: ServerContext) => Promise<R | ReturnType<typeof fail>> {
  return async (args, ctx) => {
    try {
      return await handler(args, ctx);
    } catch (error) {
      console.error("tool failed", error); // for our own logs; the model gets the safe message below
      return fail("The notes store had a temporary problem and nothing was changed. Try the same call again in a moment.");
    }
  };
}

// A factory: every call builds a brand-new server, so nothing from one
// request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });

  server.registerTool(
    "whoami",
    {
      title: "Show who is signed in",
      description: "Return the signed-in user's id, the company this connection is for, and the user's current role (admin or member).",
      outputSchema: z.object({ userId: z.string(), orgId: z.string(), role: z.enum(["admin", "member"]) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // No inputs on purpose: identity comes from the verified token, never from the model.
    async (ctx) => {
      const { userId, orgId, role } = identityOf(ctx);
      return ok(`User ${userId} in company ${orgId}, role: ${role}.`, { userId, orgId, role });
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List the people in the signed-in user's company with their name, email and role. " +
        "Only company admins may use this; for a member it returns a 403 error, so do not retry.",
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string() })),
        truncated: z.boolean().describe("True if the company has more than 100 members and only the first 100 are shown."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    // No inputs: the company is the caller's own, so there is no way to ask about another one.
    async (ctx) => {
      const { orgId, role } = identityOf(ctx);
      // The check lives here, in the handler. Hiding a tool from a list would not stop a direct call.
      // The role was read from D1 for this very request, so a demotion applies immediately.
      if (role !== "admin") {
        return fail(
          "403 Forbidden: only company admins can list members, and your role is member. " +
            "Nothing was changed. Ask a company admin for the list.",
        );
      }
      const { results } = await env.AUTH_DB.prepare(
        "SELECT u.name, u.email, m.role FROM member m JOIN user u ON u.id = m.userId WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 101",
      )
        .bind(orgId)
        .all<{ name: string; email: string; role: string }>();
      const members = results.slice(0, 100);
      const truncated = results.length > 100;
      return ok(
        `${members.length} member(s)${truncated ? " (more not shown)" : ""}:\n` +
          members.map((m) => `- ${m.name} <${m.email}> (${m.role})`).join("\n"),
        { members, truncated },
      );
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List your own saved account notes (the signed-in user's, in this company), newest first, showing id, title, category and date only (not the note text). " +
        "Use this to browse notes or to find a note's id. To read a note's full text, call get_note with its id.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum notes to return, 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe("Paging cursor: pass the nextCursor from the previous list_notes result to get the next page."),
      }),
      outputSchema: z.object({
        notes: z.array(summarySchema),
        nextCursor: z.string().optional().describe("Present only when more notes exist."),
      }),
      // Reads only; touches nothing outside our own KV store.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ limit, cursor }, ctx) => {
      // Listing by prefix is what keeps this to the caller's own notes.
      const page = await env.NOTES.list<NoteSummary>({ prefix: notePrefix(identityOf(ctx)), limit, cursor });
      const notes = page.keys
        .map((key) => key.metadata)
        .filter((meta): meta is NoteSummary => meta !== undefined && meta !== null)
        // ISO dates sort correctly as plain text, so newest first is a simple compare.
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const nextCursor = page.list_complete ? undefined : page.cursor;

      const text = notes.length
        ? `Found ${notes.length} note(s)${nextCursor ? " (more available: pass nextCursor to see them)" : ""}:\n` +
          notes.map((n) => `- ${n.id} [${n.category}] ${n.title}`).join("\n")
        : "No notes yet. Use create_note to add one.";
      return ok(text, { notes, nextCursor });
    }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Return the full text of one note by its id. Use after list_notes or create_note gave you the id. " +
        "If you do not have the id, call list_notes first.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ id }, ctx) => {
      // Someone else's id simply is not found under your prefix, so we reveal nothing about it.
      const note = await env.NOTES.get<Note>(noteKey(identityOf(ctx), id), "json");
      if (!note) return fail(`No note with id ${id}. Call list_notes to see the ids that exist.`);
      return ok(`${note.title} [${note.category}, ${note.createdAt}]\n\n${note.body}`, { note });
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new account note on the Stockroom notes server, for example a call summary " +
        "or a follow-up promise about a customer. The note is private to the signed-in user. It is not the assistant's personal memory. " +
        "Returns the new note's id. Does not edit existing notes: to change something, create a new note.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(100).describe("Short headline, for example 'Karachi Foods wants price list'."),
        body: z.string().trim().min(1).max(2000).describe("The note text: what happened and what is promised or next."),
        category: z
          .enum(CATEGORIES)
          .default("other")
          .describe("Type of note: call, meeting, follow-up (something promised), or other. Defaults to other."),
      }),
      outputSchema: z.object({ note: noteSchema }),
      // Writes data, but never overwrites or removes anything. Calling it twice makes two notes, so not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(async ({ title, body, category }, ctx) => {
      const note: Note = { id: crypto.randomUUID(), title, body, category, createdAt: new Date().toISOString() };
      const summary: NoteSummary = { id: note.id, title, category, createdAt: note.createdAt };
      // KV metadata is capped at 1 KB: title (max 100 chars) + the rest fits comfortably.
      await env.NOTES.put(noteKey(identityOf(ctx), note.id), JSON.stringify(note), { metadata: summary });
      notifier.current?.resourcesChanged(); // the list of note:// resources just changed
      return ok(`Saved note ${note.id}: ${title}`, { note });
    }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one note by its id. This cannot be undone. Use only when the user clearly asks to " +
        "remove that note. If you only have a title, call list_notes first to find the id.",
      inputSchema: z.object({ id: noteId }),
      outputSchema: z.object({ deletedId: z.string() }),
      // destructiveHint makes the client ask before running it. Repeating it leaves the same end state, so idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(async ({ id }, ctx) => {
      const key = noteKey(identityOf(ctx), id);
      const existing = await env.NOTES.get(key);
      if (existing === null) return fail(`No note with id ${id}, so nothing was deleted. Call list_notes to see the ids that exist.`);
      await env.NOTES.delete(key);
      notifier.current?.resourcesChanged();
      return ok(`Deleted note ${id}.`, { deletedId: id });
    }),
  );

  // ---- Resources: the same notes, but chosen by the user or app, not by the model. ----
  // Scoped exactly like the tools. The SDK marks these results cacheScope "private" by default,
  // so a shared cache will not hand one user's list to another.
  // One template covers every note. The list callback tells clients which notes exist
  // right now; the read callback returns one note's text. Both read the same KV store the tools use.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async (ctx) => {
        // First 100 notes only: a resource list is a menu, not an export. Newest first, like list_notes.
        const page = await env.NOTES.list<NoteSummary>({ prefix: notePrefix(identityOf(ctx)), limit: 100 });
        const notes = page.keys
          .map((key) => key.metadata)
          .filter((meta): meta is NoteSummary => meta !== undefined && meta !== null)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return {
          resources: notes.map((n) => ({
            uri: `note://${n.id}`,
            name: n.title,
            description: `${n.category} note, ${n.createdAt}`,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved Stockroom account note. The content is the note's title, category, date and text.",
      mimeType: "text/plain",
    },
    async (uri, variables, ctx) => {
      // Same UUID check as the tools, so a made-up address never reaches KV.
      const parsed = noteId.safeParse(Array.isArray(variables.id) ? variables.id[0] : variables.id);
      if (!parsed.success) throw new Error("Not a valid note address. Use note://<id> with an id from the resource list.");
      const note = await env.NOTES.get<Note>(noteKey(identityOf(ctx), parsed.data), "json");
      if (!note) throw new Error(`No note with id ${parsed.data}. It may have been deleted: refresh the resource list.`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: `${note.title} [${note.category}, ${note.createdAt}]\n\n${note.body}` }],
      };
    },
  );

  // ---- Prompt: a message template the person picks (often from a slash menu). ----
  // It only writes instructions. The model then uses the tools and resources above to do the work.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Ask for a short summary of the Stockroom account notes, optionally only one category.",
      argsSchema: z.object({
        category: z.enum(CATEGORIES).optional().describe("Only summarize notes of this category. Leave empty for all notes."),
      }),
    },
    ({ category }) => {
      const scope = category ? `the notes in the "${category}" category` : "all of the account notes";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Summarize ${scope} from the Stockroom notes server. ` +
                "Use the list_notes tool to find them, then get_note to read the ones you need (or read their note:// resources). " +
                "Group the summary by customer, and finish with a list of follow-ups that were promised and not yet done. " +
                "If there are no matching notes, say so instead of guessing.",
            },
          },
        ],
      };
    },
  );

  return server;
}
