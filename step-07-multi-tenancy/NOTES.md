Live MCP URL: https://learn-mcp-step-07.mayansohail.workers.dev/mcp

# Step 07 notes: multi-tenancy

## What was built

- **One tenant context per request** (`src/tenant.ts`): company, user, role and tier, from the verified token and a fresh database lookup. No tool takes a company or user ID.
- **A tenant router** (`src/router.ts`): shared-tier companies use one database with row-level security, and an enterprise company has its own Neon project and Hyperdrive config. Tools don't know which they are using.
- **Company tools:** `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, plus an `/invitations` page where an invited person accepts.
- **Tenant-scoped helpers** for KV keys, Durable Object names and the envelope that later background work will carry.
- **Tests:** 178 pass, including the cross-tenant suite in `test/tenancy/`. The decision record and test results are in [TENANCY.md](TENANCY.md).

Optional single sign-on (instruction 6) was not built.

## Live tests (2026-12-20)

| Who                             | Client  | What happened                                                                                                                  |
| ------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Shop (admin of its company)     | Claude  | Saw `SO-SHOP-1`, and no orders for the retailer's customer (`claude.png`)                                                      |
| Retailer (admin of its company) | ChatGPT | Saw `SO-RETAIL-1`, and no orders for the shop's customer (`chatgpt.png`)                                                       |
| Retailer                        | ChatGPT | Set the sales threshold to 250000 and invited Shop as a member                                                                 |
| Shop, now in two companies      | Claude  | Got the company picker (`claude-picker.png`), chose the retailer, and was refused when changing settings (`claude-member.png`) |

## Which database did each company reach?

I queried both databases as the owner:

| Database                  | Marked order found | Retailer's orders | Retailer's settings row |
| ------------------------- | ------------------ | ----------------- | ----------------------- |
| Shared (`step-07` branch) | `SO-SHOP-1` only   | none              | none                    |
| Retailer's own project    | `SO-RETAIL-1` only | 361               | threshold 250000        |

## Things that surprised me

- Reconnecting ChatGPT kept signing in as Shop. The browser was still signed in to the server, and deleting the connector doesn't end that. There is no "sign out" link on the consent page yet.
- The server sends no email, so before Shop could accept the invitation, its address had to be marked verified in D1 by hand.

Practice: 1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 A, 9 B, 10 C, 11 A, 12 B, 13 D, 14 A, 15 D (14 of 15; missed 6, the answer is D)

# Reflection:

- **What I learned:** I learned that one MCP server can serve many clients at once, without any data leaks, on the condition that the company ID comes from a verified signin token instead of the model passing it as a parameter. I learned 3 different ways to separate company data, either using separate databases, separate schemas, or one table with row-level security (RLS).  In the case of Stockroom, a shared table with RLS was used for multiple smaller shops, and a separate database was used for a larger client. The server verifies membership on every call, which means that a person no longer a member of the company is stopped on their next request. RLS only covers the database itself, but not jobs, queues, or settings, and those are separate for each clients. Labels were used to separate them for each client with their respective company names. And lastly I learned to test the tests themselves by intentionally planting bugs the tests are supposed to catch.  
- **What was hard and how I got past it:** I had a difficulty in understanding fallback to the shared database, and now I understand that the real issue was not about permission or who reads what. It was about breaking the client's promise, which was that they paid for their data to be kept separately. Also, testing was a bit difficult for me with ChatGPT since even deleting the connector did not reset sign-in and instead kept redirecting me to the OAuth callback page. I had to ask my coding agent to remove signed in sessions from that specific account so a new signin/signup page could be triggered upon reconnecting my server. Also, my invitation failed to get accepted in the absence of a verified email. The address had to be marked as verified manually.  
- **What I will learn next on my own:** First, how to let a company's staff sign in with the work account they already have, so they don't need a new login. Second, how to add a "Not you? Sign out." link to the approval screen, which would have prevented the ChatGPT mix-up. Third, how to close a company's account completely, so none of its information is left behind. After that, I'll apply the same ideas to things that belong to individual people, like waiting lists of tasks and jobs that happen over time. The main habit I will practice there is double-checking that something is still allowed right before I do it.
