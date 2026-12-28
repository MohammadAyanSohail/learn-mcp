Live MCP URL: https://learn-mcp-step-11.mayansohail.workers.dev/mcp

# Step 11 notes: per-user state with Durable Objects

Route: FDE Hackathon
Hours: in class 0 · at home 2 · total 2

## What I built and how to run it

Step 10's server now remembers a draft order between messages.

| Tool           | What it does                                              |
| -------------- | --------------------------------------------------------- |
| `add_to_draft` | adds products to my draft, a bit at a time                |
| `view_draft`   | shows the draft, changes nothing                          |
| `clear_draft`  | deletes the draft                                         |
| `submit_draft` | writes the draft to Neon as a real order, then empties it |

```
chat ──▶ Worker ──▶ UserState (one per company + user) : draft, write limit
                        │ submit_draft
                        ▼
                      Neon : the real order
```

- **One notepad per person per company.** The Durable Object is named `org:<orgId>:user:<userId>`, taken from the sign-in token and never from tool input.
- **Write limit:** 20 changes in any 60 seconds. All write tools share it, including the ones from earlier steps.
- **Old drafts:** an alarm deletes a draft left untouched for 24 hours.

Run it: `npm install`, `npm test` (needs the `step-11-dev` Neon branch), `npm run deploy`.

## My decisions

- **Why a Durable Object, not Workers KV or a variable:** a variable is lost when the Worker restarts, and KV can be up to a minute out of date. A draft and a counter must be exact.
- **Submitting twice cannot make two orders.** The draft's ID is sent with the order, so a retry gets the same order back.
- **The draft is locked while it is being submitted**, so no new line can slip in and be lost.
- **One shared enterprise Hyperdrive.** The free plan allows 10 configs, so step 11 reuses `learn-mcp-step-10-enterprise`, which points at the same database.

## Testing in Claude and ChatGPT

| Check                                 | Claude (Shop)                              | ChatGPT (Retailer)                         |
| ------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| Draft built over several messages     | yes                                        | yes                                        |
| Submitted                             | yes, SO-1361, Rs. 15,855                   | yes, SO-1361, Rs. 15,855                   |
| Asked me to confirm before submitting | no, it submitted right away                | yes                                        |
| 30 calls in a row                     | 20 accepted, 21st refused (`RATE_LIMITED`) | 20 accepted, 21st refused (`RATE_LIMITED`) |
| Draft shown, then deleted             | yes, 20 Black Tea                          | yes, 20 Black Tea                          |

Both orders are numbered SO-1361 because the two companies have separate data.

**The confirmation difference:** `submit_draft` asks the model to get a yes first, but the server does not enforce it, so each app handles it in its own way. Step 16 adds a confirmation that the server enforces.

## Tenant isolation

The object's name holds both the company and the user, so nobody can name someone else's draft. `test/draft.test.ts` covers the drafts and the limit, and the cross-tenant tests from earlier steps still pass.

Practice: 1 A, 2 D, 3 A, 4 A, 5 D, 6 B, 7 C, 8 B, 9 D, 10 A, 11 B, 12 C, 13 C, 14 C, 15 D
Score: 10/15 (missed 5, 6, 8, 13, 14), from a quiz run.

## Reflection

- **What I learned:** A Cloudflare Worker is stateless, which means that it forgets everything on the next request or call. This means that anything which neds to be exact must have a 'home'. With Durable Objects, every person in every company gets its own storage compartment, and I used it for a draft_order tool and rate limited it to 20 writes/min. The real orders and other sales data is saved in Neon DB. With this, every draft's ID stops a repeated submit from creating a duplicate order.

  

- **What was hard, and how I got past it:** There was no major challenges, apart from creating Hyperdrive initially, which failed with 'fetch failed'. It was probablity a small network issue, and re-running worked. I was also surprised to see that Claude submitted the order straight away when I asked it to, but ChatGPT asked me once more, even after I gave it the green light. I also realized that the tool can only ask the model to confirm, and the app makes a decision to choose what to show to me.

- **What I will learn next on my own:** Next, I want to understand queues, so that a large order import can run in the background when the user keeps chatting with the model. I also want to see how a server can force a real 'yes' signal instead of depending on the model making a decision.
