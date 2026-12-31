Live MCP URL: https://learn-mcp-step-13.mayansohail.workers.dev/mcp

# Step 13 notes: year-end reports with Cloudflare Workflows

Route: FDE Hackathon
Hours: At home: 1, In class: 0, Total: 1

## What I built and how to run it

Step 12's server now builds a year-end sales report in the background, waits for an admin's approval and then publishes it.

| Tool                 | What it does                                           |
| -------------------- | ------------------------------------------------------ |
| `start_sales_report` | starts the job for one year and returns a report ID    |
| `get_report_status`  | shows the status, the current step and the summary     |
| `approve_report`     | admins only: sends the approval the job is waiting for |

```
month-01 ... month-12 ──▶ save-report ──▶ wait for approval ──▶ publish
                                              │
                                              └─ 7 days with no answer ──▶ expired
```

- **Finished steps are saved.** After a crash, a finished month is not read again; an unfinished one starts over.
- **Totals, not orders.** A step can hand back at most 1 MiB, so each month returns its totals.
- **No duplicates.** The report row is keyed by company and run ID, and each change only applies from the expected status.
- **Permission is checked again.** Right before publishing, the approver must still be an admin and the starter still a member.
- **Expired, not deleted.** An unapproved report stays, with the reason, and is never published.

Run it: `npm install`, `npm test -- --no-file-parallelism`, `npm run deploy`. The tests make throwaway databases on the `step-13` Neon branch.

Watch the runs: `npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report`.

A failed step being retried, an expiry and a demoted approver are tested in `test/reports.test.ts`.

## Testing in Claude and ChatGPT

Both on 2026-12-30, with the report for 2026.

| Check                            | Claude (Shop)      | ChatGPT (Retailer, enterprise) |
| -------------------------------- | ------------------ | ------------------------------ |
| Building, then awaiting approval | yes                | yes                            |
| Asked before approving           | yes                | yes                            |
| Published                        | yes                | yes                            |
| Orders / revenue                 | 360 / Rs 5,494,234 | 360 / Rs 5,494,234             |

Both companies show the same numbers because they were seeded with the same sample data, in separate databases.

ChatGPT, signed in as Retailer, asked for Shop's report ID and got "You have no report with that ID" (`chatgpt-isolation.png`).

## Tenant isolation

The Workflow's params carry the company, user and request ID. Every step reaches data through the tenant router and row-level security, and the status and approval tools only look inside the caller's company.

## Practice

Practice: 1 A, 2 B, 3 B, 4 B, 5 C, 6 B, 7 D, 8 B, 9 B, 10 B, 11 A, 12 C, 13 D, 14 A, 15 B
Score: 13/15 (missed 3, 8).

## Reflection

- **What I learned:** I learned that a Workflow saves finished steps only, which means that those which were not finished will start again. A re-run should not create a duplicate sales report, and this is exactly why the row now holds the ID of the run. I built a Workflow that waits for a manager's approval, times out if nobody answers in a week, and checks the permissions of the starter and the manager before approving.
- **What was hard, and how I got past it:** It was difficult to choose what each step should save, and it took trial and error. I chose to save every month's totals, not each order. The permission check was hard, and it was until I saw that it happens once at publising and not 'every so often'. The free Neon and Hyperdrive slots were full, so I freed one of each and let step 8 share step 10's connection.
- **What I will learn next on my own:** The next step adds on MCP Tasks on top of this Workflow. My missed questions also show where to focus on, such as what action to take when an external service can't  detect a duplicate call. 
