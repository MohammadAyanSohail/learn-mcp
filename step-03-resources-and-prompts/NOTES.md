Live MCP URL: https://learn-mcp-step-03.mayansohail.workers.dev/mcp  (confirm this after `npm run deploy` prints the real URL)

# Step 03 notes

Step 02's notes server now offers all three MCP primitives. The four notes tools are unchanged. New in this step:

- **Resource template `note://{id}`.** `resources/list` shows the first 100 notes (title, category, date), and `resources/read` returns one note's text. An invalid or deleted id gives a clear error.
- **Prompt `summarize_notes`** with one optional argument, `category` (`call`, `meeting`, `follow-up`, `other`). It writes a message that tells the model to use `list_notes` and `get_note` (or the `note://` resources), group by customer and list open follow-ups. I used `category` instead of the README's "tag" because our notes have categories, not tags.
- **List-changed notification.** `create_note` and `delete_note` call `resourcesChanged()` on the handler's notify controls (`src/notifier.ts` holds them so `server.ts` does not import `index.ts`).

## Files

- `src/index.ts`: builds the handler once and hands its `notify` controls to `src/notifier.ts`.
- `src/server.ts`: the four tools from step 02, plus the resource template and the prompt.
- `src/notifier.ts`: a small shared box for the notify controls.
- `test/notes.test.ts`: the step 02 tests plus resources (list, read, template, bad and unknown address) and the prompt.

## Run, test, deploy

Run these in this folder (`step-03-resources-and-prompts`).

```powershell
npm install
npm run dev        # local server at http://127.0.0.1:8787/mcp
npm test
npm run typecheck
npm run deploy     # makes the code public
```

It uses the same KV namespace (`NOTES`) as step 02, so notes made in step 02 appear here too.

## Why the notification only reaches some clients

The server is stateless: every request builds a fresh server and nothing stays open between requests. A list-changed notification can only be pushed to a client that opened a `subscriptions/listen` stream, and the stream lives on the same handler. `resourcesChanged()` does nothing when nobody is listening, so a client without a stream just sees the new list the next time it calls `resources/list`. That is fine for this step: the data is always correct, only the live refresh is optional. (Also, with several copies of the Worker running, a notification only reaches listeners connected to the same copy.)

## Why prompts are rarely used, and how a skill differs

- **Who picks it.** A prompt is chosen by the person (a slash menu or button), so it only runs when they remember it exists and their client shows it. A skill (step 10) is chosen by the model, which reads its short description and loads it when the task matches.
- **When it loads.** A prompt arrives as a message the moment it is picked. A skill's instructions load only when needed, so many skills cost almost nothing until used.
- **Across clients.** Support for prompts varies by client and is often missing, while skills travel with the server as `skill://` resources that any client able to read resources can load. A skill can also hold more than one message: steps, files and examples.

## Tool, resource or prompt? (every feature)

| Feature                  | Primitive | Why                                                                                                           |
| ------------------------ | --------- | ------------------------------------------------------------------------------------------------------------- |
| `list_notes`, `get_note` | Tool      | The model decides when to look things up, and they take arguments (paging, id).                               |
| `create_note`            | Tool      | It changes data, so the model has to call it and the client can ask for approval. A resource can never write. |
| `delete_note`            | Tool      | Same, and it is destructive, so it carries `destructiveHint`.                                                 |
| `note://{id}`            | Resource  | A fixed address for read-only data the person or app attaches on purpose.                                     |
| `summarize_notes`        | Prompt    | A repeated request the person starts. Candidate to become a skill in step 10.                                 |

What I would move: `get_note` duplicates the resource, but I keep it because the model cannot attach resources by itself in every client (ChatGPT, for example). A prompt like `summarize_notes` is better as a skill in step 10.

## What I tested in Claude and ChatGPT

I started off by testing the resources and the prompt. In Claude, uploading a resource or a prompt led to an error which I screenshotted in `claude.png`. I also tried attaching a prompt and a resource in ChatGPT, but it did not have an option, which I screenshotted in `chatgpt.png`. I then went to the MCP Inspector, which showed the resources and the prompt.

## Reflection

I learned that each MCP connector can come with its own set of resources and prompts which the agent can use.

It was hard to deploy the server initially, but that was a Wrangler Internal Server Error, and waiting did the trick.

I want to be answerable for the code and truly understand and get into the depth of what was written, where, and why.
