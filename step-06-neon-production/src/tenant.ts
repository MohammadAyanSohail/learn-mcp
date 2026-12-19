import { env } from "cloudflare:workers";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { Client } from "pg";
import { withClient } from "./db";
import { identityOf } from "./identity";

// The only way a tool reaches business data (book lessons 19.8 and 19.9).
//
// forTenant opens one transaction, tells Postgres which company it is for, runs the tool's queries
// and commits. Row-level security (migration 0007) then lets those queries see and write only that
// company's rows, even if a query forgot its own "WHERE org_id = $1".
//
//   tool ─▶ forTenant(ctx) ─▶ BEGIN
//                             set_config('app.tenant_id', <orgId from the token>, true)
//                             ...the tool's queries...
//                             COMMIT (or ROLLBACK on any error)
//
// The company comes only from the verified token (identityOf), never from tool input. It is passed
// to set_config as a parameter ($1), never pasted into SQL. The last argument, true, makes the
// setting last only until the end of this transaction: with Hyperdrive the same database connection
// serves other requests next, and they must not inherit this company.
export async function forTenant<T>(ctx: ServerContext, work: (client: Client, orgId: string) => Promise<T>): Promise<T> {
  const { orgId } = identityOf(ctx);
  return inTenant(env, orgId, (client) => work(client, orgId));
}

// The same, for a company id that is already verified. Used by forTenant and by the tests.
export async function inTenant<T>(dbEnv: { HYPERDRIVE: { connectionString: string } }, orgId: string, work: (client: Client) => Promise<T>): Promise<T> {
  return withClient(dbEnv, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Everything the tool wrote in this transaction is undone: never half an order.
      await client.query("ROLLBACK");
      throw error;
    }
  });
}
