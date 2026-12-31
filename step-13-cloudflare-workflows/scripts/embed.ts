// Loads a company's policy documents (policies/<set>/*.md) and embeds them, one passage per numbered
// rule, and embeds each product's description.
//
//   npm run embed -- <orgId> <shop|retail>                         dev branch (.dev.vars)
//   npm run embed -- <orgId> <shop|retail> --env-file .env.step-13   the step-13 branch
//
// Run it on your machine. It calls Workers AI over HTTPS with CLOUDFLARE_ACCOUNT_ID and
// WORKERS_AI_API_TOKEN from the git-ignored .env.workers-ai. The token is deliberately NOT called
// CLOUDFLARE_API_TOKEN, because cf reads that name (from the environment or a .env file) for deploys.
// Like db:seed, it is a script you run, not an MCP tool, so no tool ever accepts a company id.
// Safe to run twice: each document is replaced, never duplicated.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { checkVectors, EMBEDDING_MODEL, splitRules, toVectorLiteral } from "../src/passages.ts";

const SETS = ["shop", "retail"];

export async function embedWithWorkersAi(texts: string[]): Promise<number[][]> {
  const { CLOUDFLARE_ACCOUNT_ID: account, WORKERS_AI_API_TOKEN: token } = parseEnv(readFileSync(".env.workers-ai", "utf8"));
  if (!account || !token) throw new Error("Fill CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env.workers-ai.");
  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += 50) {
    const batch = texts.slice(i, i + 50);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${EMBEDDING_MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    const body = (await response.json()) as { success?: boolean; errors?: { message: string }[]; result?: { data?: unknown } };
    if (!response.ok || !body.success) throw new Error(`Workers AI failed (${response.status}): ${body.errors?.map((e) => e.message).join("; ") ?? "no detail"}`);
    vectors.push(...checkVectors(body.result?.data, batch.length));
  }
  return vectors;
}

export async function embedCompany(connectionString: string, orgId: string, set: string, log = console.log) {
  const dir = join("policies", set);
  const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  const documents = files.map((file) => {
    const text = readFileSync(join(dir, file), "utf8");
    return { id: file.replace(/\.md$/, ""), title: text.split(/\r?\n/)[0].replace(/^#\s*/, ""), passages: splitRules(text) };
  });

  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Neon connection error", error.message));
  await client.connect();
  try {
    // Embed first, then open the transaction, so a failed AI call changes nothing.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id", [orgId]);
    await client.query("ROLLBACK");
    if (products.length === 0) throw new Error("No products found for that company id. Check the id (the whoami tool shows it) and run db:seed first.");

    const texts = [...documents.flatMap((d) => d.passages.map((p) => p.content)), ...products.map((p) => p.description)];
    const vectors = await embedWithWorkersAi(texts);

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    let next = 0;
    for (const doc of documents) {
      // Deleting the document removes its old passages too (ON DELETE CASCADE): the old version is replaced whole.
      await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.id]);
      await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, doc.id, doc.title]);
      for (const passage of doc.passages) {
        await client.query(
          "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
          [orgId, doc.id, passage.line, passage.content, toVectorLiteral(vectors[next++])]);
      }
      log(`${doc.id}: ${doc.passages.length} passages`);
    }
    for (const product of products) {
      await client.query("UPDATE products SET description_embedding = $1::vector WHERE org_id = $2 AND product_id = $3",
        [toVectorLiteral(vectors[next++]), orgId, product.product_id]);
    }
    log(`products: ${products.length} descriptions embedded`);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

if (process.argv[1]?.endsWith("embed.ts")) {
  const [orgId, set] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const flag = process.argv.indexOf("--env-file");
  const envFile = flag === -1 ? ".dev.vars" : process.argv[flag + 1];
  if (!orgId || !SETS.includes(set)) {
    console.error(`Usage: npm run embed -- <orgId> <${SETS.join("|")}> [--env-file .env.step-13]   (get the id from the whoami tool)`);
    process.exit(1);
  }
  const url = parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL;
  if (!url) { console.error(`DATABASE_URL is not set in ${envFile}.`); process.exit(1); }
  await embedCompany(url, orgId, set);
}
