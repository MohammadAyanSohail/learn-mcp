import { env } from "cloudflare:workers";
import { McpServer, ResourceTemplate, completable } from "@modelcontextprotocol/server";
import { notifier } from "./notifier";
import { z } from "zod";

// Notes live in Workers KV (the NOTES binding), never in a variable in this file.
// Cloudflare may run many copies of this Worker, and each copy would have its own
// private memory. KV is the one place every copy can read and write.
//
// Python analogy: KV is a dict shared by every copy of your server, stored in the cloud.
// Each note is saved under the key "note:<id>". We also copy the title and category into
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

const keyFor = (id: string) => `note:${id}`;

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
function guard<A, R>(handler: (args: A) => Promise<R>): (args: A) => Promise<R | ReturnType<typeof fail>> {
  return async (args) => {
    try {
      return await handler(args);
    } catch (error) {
      console.error("tool failed", error); // for our own logs; the model gets the safe message below
      return fail("The notes store had a temporary problem and nothing was changed. Try the same call again in a moment.");
    }
  };
}

// A factory: every call builds a brand-new server, so nothing from one
// request can leak into another.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the saved account notes in the shared notes store, newest first, showing id, title, category and date only (not the note text). " +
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
    guard(async ({ limit, cursor }) => {
      const page = await env.NOTES.list<NoteSummary>({ prefix: "note:", limit, cursor });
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
    guard(async ({ id }) => {
      const note = await env.NOTES.get<Note>(keyFor(id), "json");
      if (!note) return fail(`No note with id ${id}. Call list_notes to see the ids that exist.`);
      return ok(`${note.title} [${note.category}, ${note.createdAt}]\n\n${note.body}`, { note });
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new account note in the shared notes store (the Stockroom notes server), for example a call summary " +
        "or a follow-up promise about a customer. This is the team's notes list, not the assistant's personal memory. " +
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
    guard(async ({ title, body, category }) => {
      const note: Note = { id: crypto.randomUUID(), title, body, category, createdAt: new Date().toISOString() };
      const summary: NoteSummary = { id: note.id, title, category, createdAt: note.createdAt };
      // KV metadata is capped at 1 KB: title (max 100 chars) + the rest fits comfortably.
      await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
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
    guard(async ({ id }) => {
      const existing = await env.NOTES.get(keyFor(id));
      if (existing === null) return fail(`No note with id ${id}, so nothing was deleted. Call list_notes to see the ids that exist.`);
      await env.NOTES.delete(keyFor(id));
      notifier.current?.resourcesChanged();
      return ok(`Deleted note ${id}.`, { deletedId: id });
    }),
  );

  // ---- Resources: the same notes, but chosen by the user or app, not by the model. ----
  // One template covers every note. The list callback tells clients which notes exist
  // right now; the read callback returns one note's text. Both read the same KV store the tools use.
  const readNote = async (uri: URL, variables: Record<string, string | string[]>) => {
    // Clients may add a trailing slash or change the case of the address, so tidy it before checking.
    const raw = String(Array.isArray(variables.id) ? variables.id[0] : variables.id).replace(/\/+$/, "").toLowerCase();
    const parsed = noteId.safeParse(raw);
    if (!parsed.success) throw new Error("Not a valid note address. Use note://<id> with an id from the resource list.");
    const note = await env.NOTES.get<Note>(keyFor(parsed.data), "json");
    if (!note) throw new Error(`No note with id ${parsed.data}. It may have been deleted: refresh the resource list.`);
    return {
      contents: [{ uri: uri.href, mimeType: "text/plain", text: `${note.title} [${note.category}, ${note.createdAt}]\n\n${note.body}` }],
    };
  };

  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        // First 100 notes only: a resource list is a menu, not an export. Newest first, like list_notes.
        const page = await env.NOTES.list<NoteSummary>({ prefix: "note:", limit: 100 });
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
    readNote,
  );

  // Same notes, for clients that write the address with a trailing slash. Not shown in lists.
  server.registerResource(
    "note-slash",
    new ResourceTemplate("note://{id}/", { list: undefined }),
    { title: "Account note (trailing slash)", mimeType: "text/plain" },
    readNote,
  );

  // ---- Prompt: a message template the person picks (often from a slash menu). ----
  // It only writes instructions. The model then uses the tools and resources above to do the work.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Ask for a short summary of the Stockroom account notes, optionally only one category.",
      argsSchema: z.object({
        // A plain optional string, so a blank box is accepted. completable() adds the suggestion list for clients that ask for it (describe() goes inside it, and optional() outside).
        category: completable(z.string().describe("call, meeting, follow-up, other (blank = all)"), (typed) =>
          CATEGORIES.filter((c) => c.startsWith(String(typed ?? "").trim().toLowerCase())) as string[],
        ).optional(),
      }),
    },
    ({ category: rawCategory }) => {
      // Forgiving match: ignore case, spaces and one trailing "s" ("Meetings" -> "meeting").
      const typed = (rawCategory ?? "").trim().toLowerCase();
      const category = CATEGORIES.find((c) => c === typed || c === typed.replace(/s$/, ""));
      const scope = category ? `the notes in the "${category}" category` : "all of the account notes";
      const unknown = typed !== "" && typed !== "all" && !category
        ? `The category "${rawCategory}" is not one of call, meeting, follow-up or other, so summarize all notes and tell the user that. `
        : "";
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                unknown + `Summarize ${scope} from the Stockroom notes server. ` +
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
