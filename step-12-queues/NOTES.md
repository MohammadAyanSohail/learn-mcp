Live MCP URL: https://learn-mcp-step-12.mayansohail.workers.dev/mcp

# Step 12 notes: bulk order import with Queues

Route: FDE Hackathon
Hours: in class: 0, at home: 3, total: 3

## What I built and how to run it

Step 11's server now imports many past orders from CSV text, in the background.

| Tool                 | What it does                                               |
| -------------------- | ---------------------------------------------------------- |
| `bulk_import_orders` | takes CSV text, queues it and returns an import ID at once |
| `get_import_status`  | shows rows done, rows failed and why                       |

```
chat ──▶ Worker ──▶ queue (50 rows per message) ──▶ consumer ──▶ Neon
                        │ fails 3 retries
                        ▼
                 dead-letter queue ──▶ rows marked failed
```

- **Twice is safe.** A queue can deliver a message again. Each row is recorded with its import ID and row number in the same transaction as its order, so a second delivery skips it.
- **Permission is checked again.** The consumer re-checks that the user is still an admin of the company before it writes.
- **Limits:** 1,000 rows and 60,000 characters per import.

Run it: `npm install`, `npm test -- --no-file-parallelism` (needs the `step-12-dev` Neon branch; in parallel my connections drop), `npm run deploy`.

## If clients support file uploads

Today the CSV passes through the model's context, so it must stay small. With MCP's File Uploads extension, the server would give the client a pre-signed upload address, the file would go straight to Cloudflare R2 under an `org:<orgId>:` key, and the queue message would carry that key instead of the rows.

## Testing in Claude and ChatGPT

The same 10-row CSV, 4 of them bad on purpose, on 2026-12-29.

| Check                         | Claude (Shop)              | ChatGPT (Retailer)             |
| ----------------------------- | -------------------------- | ------------------------------ |
| Rows imported / failed        | 6 / 4                      | 6 / 4                          |
| Reasons shown for failed rows | yes, rows 6 to 9           | yes, rows 6 to 9               |
| Asked me to confirm first     | no, it imported right away | yes                            |
| Database the orders went into | shared                     | the company's own (enterprise) |

Failed rows: unknown customer, unknown product, quantity 0 and a date in the future. Both queues (main and dead-letter) had nothing waiting afterwards.

The confirmation difference is the same as in step 11: the tool only asks the model to confirm, and the server does not enforce it.

## Tenant isolation

Every queue message carries the company, user and request ID. The consumer checks membership and role again, and row-level security limits every write to that company. `test/imports.test.ts` covers this.

## Practice

Practice: 1 B, 2 B, 3 C, 4 C, 5 A, 6 D, 7 C, 8 A, 9 D, 10 B, 11 A, 12 D, 13 A, 14 C, 15 A
Score: 10/15 (missed 3, 5, 6, 14, 15).

## Reflection

- **What I learned:** I learned that a large task should not put the chat on hold. `bulk_import_orders` returns an import ID instantly like a shop receipt, and the queue works through the rows in 50 slips at a time. 1 slip can come twice, so every row is recorded from import ID and row number, and it is not saved twice. Unacceptable rows come back with a reason for why they were not accepted, and temporary DB problems are tried again. Also, the messages which keep failing, go to a queue for 'dead-letters'. The consumer also rechecks that I still have the `admin` role before writing to the rows.

- **What was hard, and how I got past it:** The hard part was making space for new Neon branches and hyperdrive connections, since the free plan had reached its limit. I deleted two old practice branches and one duplicate connection, moving step 9 to share step 10's hyperdrive connection. A few tests also failed due to DB connections dropping, and they later passed on the next run.

- **What I will learn next on my own:** I will learn CF Workflows next in step 13. A queue is suitable for many small tasks, but a workflow is for one job with sequential steps rather than parallel steps. I think of it as frying samosas (where parallel tasks can be executed) and pizza (where you have to wait before a step is done). When making samosas, you can fry any samosa first, and if one burns, then you only retry that one. But when you're making pizza, you can't top it with sauce before the dough has risen. I want to know when to choose each one.
