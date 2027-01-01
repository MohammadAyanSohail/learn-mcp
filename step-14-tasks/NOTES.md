Live MCP URL: https://learn-mcp-step-14.mohammadayan.workers.dev/mcp

# Step 14 notes: the sales report as an MCP task

Route: FDE Hackathon

## What I built and how to run it

Step 13's year-end report can now be started as an MCP task: the app gets a task handle at once and follows it until the report is ready.

| Tool or method          | What it does                                                  |
| ----------------------- | ------------------------------------------------------------- |
| `generate_sales_report` | starts the report as a task (apps with Tasks support)         |
| `tasks/get`             | reads the task's status and, at the end, the report           |
| `tasks/update`          | sends the yes or no for a report covering more than one year  |
| `tasks/cancel`          | cancels the task and terminates its Workflow run              |
| `start_sales_report`    | the fallback for apps without Tasks, with `get_report_status` |

```
generate ──▶ (more than 1 year? input_required: "go on?") ──▶ working ──▶ completed
                                                              (includes waiting for an admin)
```

- **A task ID is not permission.** Another company, or another member, gets "Task not found". A company admin may follow a member's task.
- **Only the person who asked can confirm**, and they must still be a member when they answer.
- **A status card** shows the progress and then the finished report.

Run it: `npm install`, `npm test`, `npm run deploy`. This step is on a second Cloudflare account and a second Neon project, because the free limits on the first were full.

## Testing in Claude and ChatGPT

Both on 2027-01-01, with the report for 2026 (company Shop).

| Check                                  | Claude             | ChatGPT             |
| -------------------------------------- | ------------------ | ------------------- |
| Supports MCP Tasks                     | no                 | no                  |
| Fallback (`start_sales_report`) worked | yes                | yes                 |
| Status card showed the finished report | yes (`claude.png`) | yes (`chatgpt.png`) |
| Orders / revenue                       | 360 / Rs 5,494,234 | 360 / Rs 5,494,234  |

Both apps got the server's message "This app does not support MCP Tasks. Nothing was started." Extension support by client: https://modelcontextprotocol.io/extensions/client-matrix

Because neither app offered Tasks, confirming a multi-year report and cancelling could not be tried there. They are tested in `test/report-tasks.test.ts`.

## Tenant isolation

The task ID is the report's ID, and every `tasks/get`, `tasks/update` and `tasks/cancel` re-reads the caller's company and membership, then reads the report under row-level security. The tests show another company is refused by `tasks/get` and `tasks/cancel`, and that a task whose starter was removed while it waited is cancelled with the reason.

## Practice

Practice: 1 D, 2 A, 3 D, 4 B, 5 A, 6 B, 7 D, 8 A, 9 B, 10 D, 11 A, 12 C, 13 D, 14 C, 15 C
Score: 10/15 (missed 2, 3, 4, 5, 13).

## Reflection

- **What I learned:** I transformed the yearly report into an MCP task. The app gets a task handle (like an order slip) at once and it goes through `working`, `input_required`, `completed`, `failed`, or `cancelled`. Only having access to that ID doesn't let you in because company and membership are checked every single time. Reports for more than a year ask a confirming question "go on?" before building, and an admin's approval comes after building the report.

   
- **What was hard, and how I got past it:** The free tier was full, so I created another Cloudflare account and Neon project. Both Claude and ChatGPT did not offer MCP tasks and fell back to `start_sales_report` instead of `generate_sales_report` which is supposed to be used with MCP tasks. The first test with Claude showed 4 cards instead of 1 card which is overwhelming, and I fixed it. In the talk, we discussed the task vs. "use another tool" error.

  
- **What I will learn next on my own:** Step 15 is going to be about events. Other things I should revisit are the `cancelled` and `expired` statuses, and Workflows and queues.
