import { Client } from "pg";

// The one place the Worker opens a connection to Neon. Only tenant.ts (forTenant) calls withClient:
// tools never call it or import pg, so every query runs with a company set for row-level security.
//
// A fresh Client for every request, closed when the request is done: a Worker must not keep a
// connection (or anything else) in memory between requests, because each request may run in a
// different copy of the Worker. That would be slow (a new TLS handshake and login to Neon each time),
// so the connection goes through Hyperdrive: its connectionString points at a Cloudflare pool that
// keeps warm connections to Neon, logged in as app_connector. Opening and closing "our" connection is
// then cheap, and Neon sees a few long-lived connections instead of one per request.
export async function withClient<T>(env: { HYPERDRIVE: { connectionString: string } }, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  // Without a listener, a connection that drops mid-request emits an "error" event nobody handles,
  // which crashes the whole request. With one, it is logged and the query in progress fails normally.
  client.on("error", (error) => console.error("Neon connection error", error));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
