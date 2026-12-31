import { env } from "cloudflare:workers";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CSV_HEADER, MAX_CSV_CHARS, MAX_ROWS, parseCsv } from "./csv";
import { chunk, createImport, importStatus, refuseImport, type ImportMessage } from "./imports";
import { fail, guard, ok } from "./results";
import { envelopeOf, forTenant, tenantOf, type Tenant } from "./tenant";
import { rateLimited } from "./user-state-client";

// The waiter: take the file, write down the order, hand back a token. The work happens later, in
// src/import-consumer.ts.

export async function startImport(ctx: ServerContext, rows: ImportMessage["rows"], queue: Queue<ImportMessage>): Promise<string> {
  const tenant: Tenant = tenantOf(ctx);
  const importId = crypto.randomUUID();
  // Recorded and committed before anything is sent, so a fast consumer always finds it.
  await forTenant(ctx, (client, orgId) => createImport(client, orgId, tenant.userId, importId, rows.length));
  try {
    await queue.sendBatch(chunk(rows).map((part) => ({ body: { ...envelopeOf(tenant), importId, rows: part } })));
  } catch (error) {
    // Never leave an import that looks "queued" forever.
    await forTenant(ctx, (client, orgId) => refuseImport(client, orgId, importId, "The rows could not be queued. Nothing more will be imported; start again."));
    throw error;
  }
  return importId;
}

const statusSchema = z.object({
  importId: z.string(),
  status: z.enum(["queued", "running", "finished", "refused"]),
  finished: z.boolean(),
  totalRows: z.number().int(),
  rowsDone: z.number().int(),
  rowsFailed: z.number().int(),
  refusedReason: z.string().nullable(),
  failures: z.array(z.object({ row: z.number().int(), reason: z.string() })).describe("The first 10 failed rows. Row 1 is the first line after the header."),
  moreFailures: z.number().int(),
});

export function registerImportTools(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV (admins only)",
      description:
        "Import many past orders at once from CSV text, in the background. Use it for a file or a long list of orders; use create_order for a single new order. " +
        `The first line must be exactly: ${CSV_HEADER.join(",")}. Each row becomes one order with one product. ` +
        "customer is the customer's name or email, quantity is 1 to 1000, order_date is YYYY-MM-DD or empty for today, " +
        "unit_price is the price charged or empty for today's list price. " +
        `At most ${MAX_ROWS} rows and ${MAX_CSV_CHARS} characters. It returns an importId at once; the rows are saved afterwards, ` +
        "so call get_import_status to see the result. Confirm with the user before calling, and never call it twice for the same file: " +
        "that would import every order twice. Only company admins may use this; for a member it returns a 403 error, so do not retry.",
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_CSV_CHARS).describe("The CSV text, header line first."),
      }),
      outputSchema: z.object({ importId: z.string(), totalRows: z.number().int() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guard(
      rateLimited(async ({ csv }, ctx: ServerContext) => {
        if (tenantOf(ctx).role !== "admin") {
          return fail("403 Forbidden: only company admins can import orders, and your role is member. Nothing was changed. Ask a company admin.");
        }
        const parsed = parseCsv(csv);
        if ("problem" in parsed) return fail(`${parsed.problem} Nothing was imported.`);
        const importId = await startImport(ctx, parsed.rows, env.IMPORT_QUEUE as unknown as Queue<ImportMessage>);
        return ok(
          `Import ${importId} is queued: ${parsed.rows.length} row(s). They are saved in the background. Check it with get_import_status.`,
          { importId, totalRows: parsed.rows.length },
        );
      }),
    ),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an import",
      description:
        "Show how far one of your own bulk imports has got: rows done, rows failed and why, and whether it is finished. " +
        "If finished is false, wait a few seconds before asking again. It changes nothing.",
      inputSchema: z.object({ importId: z.uuid().describe("The importId that bulk_import_orders returned.") }),
      outputSchema: statusSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async ({ importId }, ctx) => {
      const { userId } = tenantOf(ctx);
      const status = await forTenant(ctx, (client, orgId) => importStatus(client, orgId, userId, importId));
      // One answer for "not yours" and "doesn't exist", so ids can't be probed.
      if (!status) return fail("You have no import with that ID. Use the importId that bulk_import_orders returned to you.");
      const text =
        `Import ${importId}: ${status.status}. ${status.rowsDone} of ${status.totalRows} row(s) imported, ${status.rowsFailed} failed.` +
        (status.refusedReason ? `\n${status.refusedReason}` : "") +
        (status.failures.length ? `\nFailed rows (row 1 is the first line after the header):\n${status.failures.map((f) => `- row ${f.row}: ${f.reason}`).join("\n")}` : "") +
        (status.moreFailures ? `\n...and ${status.moreFailures} more failed row(s).` : "");
      return ok(text, status);
    }),
  );
}
