Live MCP URL: https://learn-mcp-step-06.mayansohail.workers.dev/mcp

# Step 06 notes: production data access on Neon

## What was built

- **Hyperdrive** in front of the `step-06` Neon branch. The config is named `learn-mcp-step-06`, and query caching is **off**: the cache matches on the query and its parameters and never sees which company is set, so it could hand one company another's rows.
- **Two database roles.** The owner runs migrations and the seed script. The Worker connects only as `app_connector`, which can read and write business rows but can't change the schema, TRUNCATE a table or bypass row-level security.
- **Two Neon branches.** `step-06` is production. `step-06-dev` is for local development and the tests, which use a throwaway database on it.
- **Three new tools:**
  - `list_orders`: filters by date range, customer and product, with cursor pagination.
  - `get_sales_summary`: totals by month, product or customer.
  - `create_order`: saves the order and its lines in one transaction, at today's list price. An optional `clientRequestId` stops a retry from creating a second order.
- **Row-level security** on all five business tables and the old spreadsheet table, with every data tool going through `forTenant`.
- **Tests:** 144 tests in 13 files pass. They connect as `app_connector`, like the deployed Worker.

## Deploying

- The first deploy of a new Worker is refused until its secrets come with it: `npx cf deploy --secrets-file <file>`, with a git-ignored file that is deleted afterwards. `cf workers secrets update` only works once the Worker exists.
- The Worker holds no database connection string. Its bindings are Hyperdrive, the D1 sign-in database, two secrets and `ENABLE_DCR`.
- `cf` copies `cloudflare.config.ts` into the build output, so the local connection string is read only in development mode.

## A bug found while testing in Claude

- **What happened:** paging through Lahore Mart's orders in Claude showed SO-1139 on both pages. ChatGPT paged correctly.
- **Cause:** `list_orders` returned the next-page cursor only in the structured result. Claude had only the text, which said more orders were available but didn't include the cursor. So it asked for "orders up to 20 May" instead, and that repeated the last order of page 1. The stored data was never wrong.
- **Why the tests missed it:** they read only the structured result.
- **Fix:** the text now includes the cursor and every returned order. `get_sales_summary` had a similar gap, so its text now lists every returned group and says clearly when more exist. New tests page through all the orders using only the text, and they fail if the cursor is taken out of it.

## Did the requests go through Hyperdrive?

Yes. While the tools were being used, `pg_stat_activity` on the `step-06` branch showed the Worker's connections as user `app_connector` with the application name `Cloudflare Hyperdrive`. The Worker also has no other way to reach Neon.

## Which check catches which tenant bug

Three checks guard company isolation. I planted each bug on purpose, ran the tests, and removed it again.

| Planted bug                                                                                        | Data matrix (`test/tenant-matrix.test.ts`, as `app_connector` under RLS)                                                                           | Policy check (`test/rls.test.ts`, reads `pg_policy`)                                     | Query check (same file as the matrix, each data function run as the owner, who bypasses RLS) |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1. A policy whose `WITH CHECK` is `true`                                                           | **Caught.** Alpha could insert rows for Beta in all five business tables, and a transaction with no company set could insert rows (6 tests failed) | **Caught.** The policy's check expression is no longer the company test (6 tests failed) | Not caught: owner and connector still read the same rows                                     |
| 2. A query outside `forTenant` (`list_orders` called `withClient` directly)                        | **Caught.** With no company set, `list_orders` saw 0 of Alpha's 360 orders                                                                         | Not caught: the policies themselves are fine                                             | Not caught: the data function itself is fine. Only the way it was called was wrong           |
| 3. A tool query with no `org_id` in its `WHERE` (`describe_schema` counted every company's orders) | **Not caught.** Row-level security still hid Beta's rows, so every answer looked right                                                             | Not caught                                                                               | **Caught.** As the owner the count included Beta's orders, so the two runs differed          |

Why bug 3 needs its own check: row-level security is the second lock, and the matrix only tests the two locks together. If a query loses its own company filter, the policy still covers for it, so nothing visible goes wrong. Then one more mistake (a role with BYPASSRLS, a dropped policy or a `SECURITY DEFINER` function) leaks data at once. The query check takes the second lock away. It runs every data function twice for the same company, once under RLS as `app_connector` and once as the owner, who bypasses RLS, and the two answers must match. Any query that relies on the policy alone then gives a different answer.

Bug 1 is the reverse case. Without `WITH CHECK`, PostgreSQL checks new rows against `USING`. With `WITH CHECK (true)`, any row may be written, including another company's. One case stayed protected even with the bug: moving one of Alpha's own rows over to Beta with `UPDATE` was still refused with error 42501.

## How the company is set

- **Tools** go through `forTenant(ctx, fn)` in `src/tenant.ts`. It opens one transaction and runs `set_config('app.tenant_id', $1, true)`, with the company from the verified token as a parameter. It runs the tool's queries, then commits, or rolls everything back on any error. The `true` makes the setting end with the transaction, so a pooled Hyperdrive connection can't carry it into another request.
- **No company set** means `current_setting('app.tenant_id', true)` is NULL, so a query sees nothing and can write nothing. It fails closed.
- **The seed script** (`scripts/seed-company.ts`) sets the company the same way. It reads the demo rows as `demo`, then writes them as the new company. The Neon owner role has BYPASSRLS, but the script doesn't rely on that.
- **The migration runner** only changes the schema, so it needs no company. A later migration that moves rows for a company would have to set the company the same way.

## The gaps from lesson 19.10, and where each is closed

- **"Not found" looks the same either way.** `create_order` says "No customer called X in your company" whether X doesn't exist or belongs to another company. The error lists only the caller's own customers. A matrix test compares the two messages.
- **No SECURITY DEFINER functions, owner-run views or materialized views** in `public` or `staging`. `test/rls.test.ts` checks the catalog, so adding one fails the tests.
- **No TRUNCATE, for either role.** TRUNCATE ignores row-level security. `app_connector` never had it, and migration 0007 revokes it from the owner too. `test/rls.test.ts` checks both roles on every table.
- **No rows in logs or errors.** The tool wrapper logs only the Postgres error code (for example 23505), never the message, because a message can quote a row. The model gets a fixed, safe sentence.
- **compare_designs** reads `staging.flat_sales`. It now has the same policy, and `app_connector` can only `SELECT` it.

# Reflection:

- **What I learned:** I learned why we need a lock for our database (row-level security) even if we have a lock on our tool's code. It's there for the case the tool lock fails. The tool lock can fail since the model decides when to call it, and the model is easily manipulable using text. Also, if someone writes a new query and forgets the `WHERE org_id = ...` filter. it can fail there, too, and even through prompt injection. I also learned roles for our Worker and for the Owner. The Worker has limited permissions (NOBYPASSRLS, no TRUNCATE), which ensure that it isn't allowed to skip row-level security and delete all the data. I also learned why we should not use cache for sales data. It is because a cache is a shared storage. Using it could leak one company's data for a request for another company's data (A's data goes to B's request). For this, we made sure to not use caching, so that every response comes from Neon, not elsewhere. I learned that Hyperdrive is used to minimize latency and decrease response times by keeping allocated resources active (removing startup/booting times). Also I learned that paging is used to prevent repeating or missing data, since the sales data changes, so page 27 now could be page 30 tomorrow. Instead of using changing page numbers, we use fixed order numbers as bookmarks.
- **What was hard and how I got past it:** This was an easier step for me. One thing I found hard to understand was the concept of paging. I was mixing up the concept of changing rows and pages. But then I differed between page numbers, row numbers, and order numbers. I used the example of a library. Page numbers show you the number of a page on the librarian's computer used to display book names and codes as rows. What we have here uses book codes (order numbers) as bookmarks, so that someone can say "Show me books after book 306" or "Show me orders after order 320".
- **What I will learn next on my own:** I will learn next how companies are chosen at signin and why no tool takes a company ID as a param, which is step 07.
