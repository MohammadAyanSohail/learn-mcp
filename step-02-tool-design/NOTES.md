Live MCP URL: https://learn-mcp-step-02.mayansohail.workers.dev/mcp

# Step 02 notes

Step 01's server turned into a notes server for Stockroom's sales reps. Four tools, with the notes stored in Cloudflare Workers KV (binding `NOTES`) so every copy of the Worker sees the same data.

- `list_notes` (read-only): id, title, category and date for each note, newest first, with paging (`limit` 1 to 50, `cursor`).
- `get_note` (read-only): the full text of one note by id.
- `create_note` (write, not destructive): `title` (1 to 100 characters), `body` (1 to 2000), `category` (`call`, `meeting`, `follow-up` or `other`). Returns the new id.
- `delete_note` (destructive): deletes one note by id. Reports an error if the id does not exist.

## Files

- `src/index.ts`: receives requests at `/mcp`. Unchanged from step 01.
- `src/server.ts`: the four tools, their schemas, annotations, structured output and error handling. `guard()` turns an unexpected KV failure into a readable tool error.
- `src/bad-example.ts`: a deliberately badly designed tool (`do_note`). It is never registered.
- `COMPARISON.md`: why the good `create_note` is called correctly more often than the bad `do_note`.
- `test/notes.test.ts`: create, read, list and delete a note; an unknown id; invalid input; annotations.

## Run, test, deploy

Run these in this folder (`step-02-tool-design`).

```powershell
npm install
npm run dev        # local server at http://127.0.0.1:8787/mcp
npm test
npm run typecheck
npm run deploy     # makes the code public
```

The KV namespace was created once with `npx wrangler kv namespace create NOTES`. Local dev and tests use a throwaway local copy, not the real namespace.

## What I tested in Claude and ChatGPT

- "Make a note: ..." did not call the tool. Both Claude and ChatGPT saved it to their own built-in memory instead. Naming the tool ("Using the notes tool, add a note ...") made them call `create_note`.
- Listing, reading, and a bad id worked in both. After the bad id gave an error, the model recovered.
- Delete: with Claude's connector permission on "needs approval" it deleted a note without asking. After I switched it to "always ask", both Claude and ChatGPT asked before `create_note` and `delete_note`.
- Invalid input comes back as a tool error naming the field ("Invalid arguments for tool create_note: title: Too small ..."), so the model can fix the call.

## What I learned

- The model chooses tools from names and descriptions only. My tool also competes with the client's own features: "make a note" sounds like built-in memory, so a good description alone did not win. Users have to say what they mean, or the tool needs a more specific domain name.
- Annotations are hints, and the client's own permission setting decides what actually happens. With "needs approval" Claude deleted a note without asking, even though `delete_note` is marked destructive. Real protection has to be in the server, which is what the confirmation step later in the bootcamp (step 16) is for.
- Memory in the Worker would fail online, because Cloudflare runs many copies. KV is shared by all of them.
- Tight schemas (enums, length limits, a UUID check on ids) turn bad calls into clear errors before any code runs.

## What was hard

- I was having trouble understanding why Claude was saving my note to account memory when I told it to make a note, but I later understood that to Claude, 'make a note' sounds similar to 'save this to your memory'.

## What I will learn next

-  In step 03, I will learn about resources and prompts. 
