import { failRows, findImport, importRows, messageSchema, refuseImport, type ImportMessage } from "./imports";
import { databaseFor } from "./router";
import { databaseOf, inTenant, resolveTenant } from "./tenant";

// The kitchen. Cloudflare calls this with a batch of messages, after the tool has already answered.
// Two kinds of failure, treated differently:
//   a bad ROW (unknown product, wrong date)  will never work: record it and accept the message;
//   a bad MOMENT (database down, a timeout)  may work later: retry the message.
// After the last retry Cloudflare moves the message to the dead-letter queue.

export const DEAD_LETTER_SUFFIX = "-dlq";
const GAVE_UP = "Could not be saved after several tries (a temporary database problem). Import this row again.";

async function databaseForCompany(env: Env, orgId: string) {
  return { HYPERDRIVE: databaseFor(env, await databaseOf(env.AUTH_DB, orgId)) };
}

async function consume(env: Env, { orgId, userId, importId, rows }: ImportMessage) {
  const database = await databaseForCompany(env, orgId);
  // Checked for every message, right before writing: the person may have been removed or demoted
  // since they started the import, and the message cannot know that.
  const tenant = await resolveTenant(env.AUTH_DB, userId, orgId);
  return inTenant(database, orgId, async (client) => {
    const found = await findImport(client, orgId, importId);
    // The import must exist in THIS company and belong to this user. A message that says otherwise
    // is wrong, however often it is retried.
    if (!found || found.user_id !== userId) return { outcome: "unknown_import" as const };
    if (found.refused_reason !== null) return { outcome: "refused" as const };
    if (!tenant || tenant.role !== "admin") {
      const reason = tenant
        ? "Stopped: the person who started this import is no longer a company admin. The remaining rows were not imported."
        : "Stopped: the person who started this import is no longer a member of the company. The remaining rows were not imported.";
      await refuseImport(client, orgId, importId, reason);
      return { outcome: "refused" as const };
    }
    return { outcome: "written" as const, ...(await importRows(client, orgId, importId, rows)) };
  });
}

// Out of retries: mark the rows failed, so the import finishes instead of waiting forever.
async function giveUp(env: Env, { orgId, userId, importId, rows }: ImportMessage) {
  await inTenant(await databaseForCompany(env, orgId), orgId, async (client) => {
    const found = await findImport(client, orgId, importId);
    if (!found || found.user_id !== userId || found.refused_reason !== null) return;
    await failRows(client, orgId, importId, rows, GAVE_UP);
  });
}

export async function handleQueue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const dead = batch.queue.endsWith(DEAD_LETTER_SUFFIX);
  for (const message of batch.messages) {
    const parsed = messageSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error("unreadable import message dropped", { queue: batch.queue, messageId: message.id });
      message.ack();
      continue;
    }
    const { orgId, requestId, importId } = parsed.data;
    try {
      if (dead) await giveUp(env, parsed.data);
      else console.log("import batch", { orgId, requestId, importId, ...(await consume(env, parsed.data)) });
      message.ack();
    } catch (error) {
      // The code and name only: a database message can quote row values.
      const code = (error as { code?: unknown }).code;
      console.error("import batch failed", { orgId, requestId, importId, code: typeof code === "string" ? code : "unknown", name: (error as Error).name });
      message.retry();
    }
  }
}
