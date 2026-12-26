Live MCP URL: https://learn-mcp-step-09.mayansohail.workers.dev/mcp

# Step 09 notes: Generative UI with MCP Apps

Route: FDE Hackathon
Hours: in class 1 · at home 3.5 · total 4.5

## What I built and how to run it

Step 8's sales server now has screens that appear inside the chat.

| Ask for                             | Tool                                   | Screen                                                         |
| ----------------------------------- | -------------------------------------- | -------------------------------------------------------------- |
| the latest orders                   | `list_orders`                          | Orders table: one page at a time, Previous / Next, total count |
| sales by month, product or customer | `get_sales_summary`                    | Bar chart, with every number written out                       |
| a new order                         | `open_order_form`, then `create_order` | Order form: fill in, review, place                             |

- Each screen is a React page built into one HTML file and served as a `ui://` resource. It may load nothing from outside.
- Only the standard `@modelcontextprotocol/ext-apps` calls, nothing Claude-only or ChatGPT-only.
- Every tool still answers in text, for a client that shows no screens.
- A button in a screen calls a tool through the host, as the signed-in user, so the server applies the same company checks.

Run it: `npm install`, `npm test` (8 screen tests and 211 server tests; the server tests need the `step-09-dev` Neon branch), `npm run preview:widgets` then open http://localhost:5199/harness.html (screens with sample data), `npm run deploy`.

## My decisions

- **A separate `open_order_form` tool.** A form linked to `create_order` would only appear after the order existed.
- **The order form has a review step** and sends one request id per order, so a double click or a retry can't create a second order.
- **Pages flip instead of growing.** The first version added rows to the bottom on "Next page". I tried it in Claude, found the list getting longer and longer, and asked for pages with a total.
- **No chart library.** The bars are drawn with plain HTML, which keeps the screen small and readable by screen readers.

## Testing in Claude and ChatGPT

| Check                            | Claude         | ChatGPT        |
| -------------------------------- | -------------- | -------------- |
| Orders table renders in the chat | yes            | yes            |
| Sales chart renders              | not tried live | not tried live |
| Order form and placing an order  | not tried live | not tried live |

Differences noticed: after I redeployed with a new result field (`totalOrders`), Claude's first page showed "Page 1 of NaN" (the total was missing from the first result, though later pages had it) while ChatGPT showed "Page 1 of 18". The screen now asks the server for a missing total instead of trusting the first result to have it.

## Tenant isolation

The screens hold no company data of their own: it arrives with each tool result. No tool takes a company id, and `test/tenancy/cross-tenant.test.ts` and `test/tenant-matrix.test.ts` check that the order list, the form's drop-down lists and the screen files give nothing of another company away.

Practice: 1 C, 2 C, 3 C, 4 D, 5 A, 6 A, 7 D, 8 C, 9 B, 10 C, 11 D, 12 D, 13 D, 14 C, 15 A (11 of 15)
Retry: 1 B, 2 B, 3 B, 4 A (answers given after the missed questions were explained)

## Reflection

- **What I learned:** MCP connectors for AI agents can have interactive UI. In earlier steps, the connections returned only text, now UIs can be rendered in chat using a contained `ui://` page with a tool pointer (a sticky note which tells what to do next), and it runs in a sandbox (so that nothing irrelevant can be fetched). After pressing 'send' in the request goes through Claude/ChatGPT representing me, which means that the same company rules from before apply here aswell. 

  
- **What was hard, and how I got past it:** The only thing I had trouble with was the 'next' button in Claude. It was not showing the total number of pages, and instead displayed 'page 1 of NaN'. However, flipping to page 2 showed 'page 2 of 18', ad 18 is the total number of pages in the sample data (20 orders per page, 360 total). This bug showed that the first results came to us without the total, probably because Claude was using the old tool description. The screen now asks the MCP server for it, and it was redeployed and checked. All tests pass, and Claude shows 'page 1 of 18' on the first request.

  
- **What I will learn next on my own:** I want to test my deployment further, with errors, null results, and what might happen right after a redeploy, in both the clients.
