import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { fail, guard, ok } from "./results";
import { orderSchema, placeOrder, orderText } from "./orders";
import { rateLimited, userState } from "./user-state-client";
import { MAX_LINES, MAX_QUANTITY, type Draft } from "./user-state";

// A draft order built over several messages. It lives in the caller's own UserState object, not in
// this Worker's memory and not in Neon. Only submit_draft touches Neon.

const draftSchema = z.object({
  customer: z.string().nullable(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
});

const view = (draft: Draft | null) => ({ customer: draft?.customer ?? null, lines: draft?.lines ?? [] });

function describeDraft(draft: Draft | null): string {
  if (!draft) return "There is no draft order.";
  return (
    `Draft order (not placed yet) for ${draft.customer ?? "(no customer chosen yet)"}:\n` +
    draft.lines.map((l) => `- ${l.quantity} x ${l.product}`).join("\n") +
    (draft.submitting ? "\nA submit did not finish. Call submit_draft again (it cannot create a second order)." : "")
  );
}

const PROBLEMS = {
  submitting:
    "This draft was being submitted and we do not know yet whether the order was saved. Nothing was added. " +
    "Call submit_draft again first (it cannot create a second order), then start a new draft.",
  too_many_lines: `A draft holds at most ${MAX_LINES} different products. Nothing was added. Submit this draft, then start another.`,
  too_many_units: `A product can have at most ${MAX_QUANTITY} units. Nothing was added. Use a smaller quantity.`,
};

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Add products to the user's draft order, which is kept between messages for 24 hours. Use it when the user is building an order " +
        "a bit at a time. Nothing is ordered until submit_draft. Adding a product already in the draft increases its quantity. " +
        "Give the customer once; giving it again replaces it. To remove something, use clear_draft and add the wanted lines again. " +
        "If the user gives a whole order at once and wants it placed now, use create_order instead.",
      inputSchema: z.object({
        customer: z.string().trim().min(1).max(100).optional().describe("The customer's exact name or email."),
        lines: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(100).describe("The product's exact name."),
              quantity: z.number().int().min(1).max(MAX_QUANTITY).describe(`Units to add, 1 to ${MAX_QUANTITY}.`),
            }),
          )
          .min(1)
          .max(MAX_LINES),
      }),
      outputSchema: draftSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(
      rateLimited(async ({ customer, lines }, ctx: ServerContext) => {
        const result = await userState(ctx).addToDraft(customer, lines);
        if ("problem" in result) return fail(PROBLEMS[result.problem]);
        return ok(describeDraft(result.draft), view(result.draft));
      }),
    ),
  );

  server.registerTool(
    "view_draft",
    {
      title: "Show the draft order",
      description: "Show the user's draft order: the customer and the products so far. It changes nothing. Drafts expire after 24 hours without a change.",
      inputSchema: z.object({}),
      outputSchema: draftSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async (_args, ctx) => {
      const draft = await userState(ctx).viewDraft();
      return ok(describeDraft(draft), view(draft));
    }),
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Delete the draft order",
      description: "Delete the user's draft order. Orders already placed are not affected. Confirm with the user before calling.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guard(
      rateLimited(async (_args, ctx: ServerContext) => {
        const cleared = await userState(ctx).clearDraft();
        return ok(cleared ? "The draft order was deleted." : "There was no draft order to delete.", { cleared });
      }),
    ),
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Place the draft order",
      description:
        "Place the user's draft order as a real sales order, at current list prices, then empty the draft. " +
        "Show the draft and get the user's confirmation first. Safe to call again if it failed: it cannot create a second order.",
      inputSchema: z.object({}),
      outputSchema: orderSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guard(
      rateLimited(async (_args, ctx: ServerContext) => {
        const state = userState(ctx);
        const draft = await state.beginSubmit();
        if (!draft) return fail("There is no draft order to submit. Nothing was created. Use add_to_draft first.");
        if (!draft.customer) {
          await state.cancelSubmit(draft.draftId);
          return fail("The draft has no customer yet. Nothing was created. Ask who it is for, then call add_to_draft with the customer and a line.");
        }
        // If this throws (for example Neon drops the connection), the order may or may not be saved.
        // The draft stays locked under the same draftId, so submitting again is safe.
        const result = await placeOrder(ctx, { customer: draft.customer, lines: draft.lines, clientRequestId: draft.draftId });
        if ("problem" in result) {
          await state.cancelSubmit(draft.draftId);
          return fail(`${result.problem} The draft is kept; use clear_draft and add_to_draft to correct it.`);
        }
        // Only now that the order is saved.
        await state.clearDraft(draft.draftId);
        return ok(orderText(result), result);
      }),
    ),
  );
}
