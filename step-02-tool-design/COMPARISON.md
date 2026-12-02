# Bad design vs good design: one notes tool

The bad version is `do_note` in `src/bad-example.ts`. The good version is `create_note` in `src/server.ts`. The bad one is never registered on the server.

| | Bad: `do_note` | Good: `create_note` |
| --- | --- | --- |
| **Name** | Vague. Could mean create, read or delete. | States the action and the thing: create a note. |
| **Description** | None. The model sees only the name. | Says when to use it, what it returns, and what it does not do. |
| **Inputs** | `data: any`, `mode: string`. The model has to guess the shape and the magic words. | `title` (1 to 100 characters), `body` (1 to 2,000), `category` as a fixed list of choices. |
| **What it does** | Writes or deletes depending on a guessed string. | Only creates. Deleting is a separate tool. |
| **Annotations** | None, so the client must assume the worst. | Marked as a write that is not destructive. `delete_note` is marked destructive. |
| **Result** | `"ok"`. The new id is never returned. | A summary plus the saved note, including its id. |
| **Errors** | Wrong input silently saves junk. | Bad input is rejected with a message naming the field. |

## Why the good version is called correctly more often

1. **The model picks tools by reading.** It cannot see your code. A clear name plus a description is what it matches to the user's request. With `do_note`, "remember that Ali wants a price list" fits as well as "delete my last note".
2. **Tight inputs leave less room to be wrong.** With `mode: string`, the model might send "add", "new" or "save". With an enum, only valid choices exist, so a wrong call fails early with a clear message.
3. **One tool, one job.** A tool that both writes and deletes cannot be marked safe or destructive. The host cannot ask before deleting without also asking before every save.
4. **Results feed the next call.** After `create_note` the model has the id and can call `get_note` or `delete_note`. After `do_note` it has `"ok"` and nothing to refer to.
5. **Better errors let the model recover.** "No note with id X. Call list_notes" is a next step. Silent success on bad input is a problem the user finds later.

The bad version still works on the happy path. It fails when the model has to choose or guess, and in front of a customer's staff that costs trust.
