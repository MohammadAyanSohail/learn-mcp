# Tenancy decision record (step 07)

Date: 2026-12-19. Status: deployed and tested live on 2026-12-20.

Stockroom serves many small distributors on a shared plan, and one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and no company may ever see another's data.

## The three isolation models

| | Shared tables + row-level security | Schema per tenant | Database or Neon project per tenant |
| --- | --- | --- | --- |
| Isolation | Logical. Postgres policies keep rows apart, so a wrong policy or an owner-role query can leak | Logical. Tables are apart, but one database and often one role still reaches all of them | Physical. A separate database, and with a separate project also separate compute and credentials |
| Cost | Lowest. One database for everyone | Low, but the catalog grows with every company | Higher. Each database needs its own connection config, and paid plans charge for each one's use |
| Migrations | Run once | Run once per company | Run once per database, so it must be scripted |
| Noisy neighbours | Possible. One company's heavy load slows the others | Possible, the same compute is shared | Mostly gone with a separate project. A separate database on one compute still shares it |
| Backups and restore | Restoring restores every company at once. One company's rows are hard to restore alone | A schema can be dumped alone, but point-in-time restore still covers everyone | Each tenant can be restored alone |
| Compliance | Hard to satisfy "our data must be in our own database" | Usually not enough for that either | Satisfies it, and can choose a region |

## Decision

- **Shared tier (most companies):** shared tables with row-level security, as built in step 6. The company is set for one transaction with `set_config('app.tenant_id', $1, true)`.
- **Enterprise tier (the large retailer):** a dedicated Neon **project**, with its own Hyperdrive config. Row-level security stays on there too, so both tiers run the same code and a routing mistake still shows no other company's rows.
- **Schema per tenant:** not used. It costs migrations per company and does not meet the retailer's demand for its own database.

Why a project and not just a branch or a second database: Neon recommends a project per tenant, it gives separate compute and credentials, it can be restored alone, and the Free plan allows up to 100 projects but only 10 branches in each ([Neon pricing](https://neon.com/pricing), [multitenancy guide](https://neon.com/docs/guides/multitenancy)).

**Not covered by row-level security:** KV keys, caches, logs, Durable Object names and background messages. These must carry the company themselves, through the tenant helpers.

## Every place the server touches company data

| Place | Today | Now |
| --- | --- | --- |
| `whoami` | Reads the identity from the token | Reads the tenant context |
| `list_company_members` | D1 query filtered by `orgId`, admin check in the handler | Company and role from the tenant context |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | `forTenant` opens a transaction on the one Hyperdrive config, row-level security applies | `forTenant` asks the tenant router for the company's database. Tools don't change |
| `compare_designs` | Also reads `staging.flat_sales`, which has the same policy | Same, covered by the cross-tenant suite |
| `list_orders` cursor | Holds an order date and ID, not a company. The next query still filters by the token's company | Tested: another company's cursor shows only your own orders |
| Resources and prompts | None registered | Nothing to scope yet |
| KV | Not used | Company settings, under `org:<orgId>:settings`, kept at most 5 minutes and cleared on update |
| `company_settings` (Neon) | New in this step | Row-level security, in the company's own database |
| `list_my_companies`, settings, `invite_member`, `remove_member` | New in this step | Company from the tenant context, people named by email, admin check in the handler |
| `/invitations` page | New in this step | Signed-in user with a verified, matching email |
| Logs | Error code and name only, and Neon connection errors. No business rows | Failed tool calls log `orgId` and `requestId` |
| Sign-in data (D1) | Users, sessions, companies, members, roles | Includes the `tenants` table (tier and database binding) |
| Scripts (`migrate`, `seed-company`) | Run by me as the owner role | `npm run db:neon:migrate:all` migrates every tenant database |

## Limits to remember

- A token speaks for one company for its whole life. To work in another company, disconnect and connect again.
- Membership and role are checked against the database on every request.
- **The server sends no email.** Email sign-up never verifies an address, so an invitation can only be accepted after I mark that address verified in D1 by hand. Real products send a verification email.
- KV is eventually consistent: after a settings change, another Cloudflare location can show the old value for about a minute.
- An enterprise company's database is chosen by a row in the D1 `tenants` table that only an operator writes. Moving a company that already has data would also need its rows copied across.
- Local development of the enterprise route connects to the enterprise project itself, which holds sample data only.

- The browser stays signed in to the server after a connector is deleted, so reconnecting can sign in the same person again. There is no sign-out link yet.

## Test results

2026-12-20, `npm test`: **178 of 178 tests pass** (17 files), against real Postgres on the `step-07-dev` branch.

`test/tenancy/cross-tenant.test.ts` uses company A (shared), company B (enterprise, its own database) and company C (shared). Every attempt to cross failed: every read tool, another company's customer name, paging cursor and resource URI, a company ID in a tool argument, a query with no `WHERE` clause, the KV keys, a signed token for a company the user isn't in, making another company active, and a removed member's token.

To check that the suite can fail, I planted two bugs and undid them:

| Planted bug | Caught by |
| --- | --- |
| The router sends enterprise companies to the shared database | "b (enterprise) sees its own data and nothing of the others" |
| The settings cache key drops the company | "KV keys start with the company" |
