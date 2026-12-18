import { Client } from "pg";

// The one place the Worker talks to Neon. Tools call withClient and never import pg themselves.
//
// A fresh Client for every request, closed when the request is done: a Worker must not keep a
// connection (or anything else) in memory between requests, because each request may run in a
// different copy of the Worker. Step 6 points this at Hyperdrive, which keeps warm connections for us.
export async function withClient<T>(env: { DATABASE_URL: string }, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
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
