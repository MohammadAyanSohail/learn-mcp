import type { ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { planOrder, writeOrder, type CreatedOrder, type NewOrder } from "./sales";
import { forTenant } from "./tenant";

// Placing an order, shared by create_order and submit_draft, so both follow the same checks.

export const orderSchema = z.object({
  orderNumber: z.string(),
  orderDate: z.string(),
  customer: z.string(),
  city: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int(), unitPrice: z.number(), lineTotal: z.number() })),
  total: z.number(),
  replayed: z.boolean().describe("True if this was a retry and the order already existed: nothing new was created."),
});

// One transaction in the caller's own company. A "problem" means nothing was written.
export function placeOrder(ctx: ServerContext, input: NewOrder) {
  return forTenant(ctx, async (client, orgId) => {
    const plan = await planOrder(client, orgId, input);
    return "problem" in plan ? plan : await writeOrder(client, orgId, plan);
  });
}

export function orderText(result: CreatedOrder): string {
  return (
    (result.replayed ? `Order ${result.orderNumber} already existed (same clientRequestId); nothing new was created.\n` : `Created order ${result.orderNumber}.\n`) +
    `${result.orderDate}, ${result.customer} (${result.city}):\n` +
    result.lines.map((l) => `- ${l.quantity} x ${l.product} at Rs ${l.unitPrice} = Rs ${l.lineTotal}`).join("\n") +
    `\nTotal: Rs ${result.total}`
  );
}
