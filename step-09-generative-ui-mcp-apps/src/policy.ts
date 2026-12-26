import type { Client } from "pg";
import { toVectorLiteral } from "./passages.ts";

// Search by meaning, run inside forTenant's transaction: the company is already set for it, so
// row-level security hides every other company's rows. Each query also says WHERE org_id = $2 as a
// second, visible guard (and so the planner can use the key), but the policy is the real wall.
//
// <=> is pgvector's cosine DISTANCE (0 = same direction, 2 = opposite). 1 - distance is the
// similarity the tools report. The question's vector is passed as a parameter and cast with
// ::vector; the model call happens before the transaction opens, never inside SQL.

// A passage must be at least this similar to count as an answer. Below it the tool abstains rather
// than hand the model its "nearest" rule, which would only be the least-bad wrong answer. The value
// is tuned with the real bge-m3 model on evals/retrieval.json (npm run eval:retrieval), not with the
// test embedder: real questions the policies answer scored about 0.6 and above, and an off-topic one about 0.28.
export const MIN_SIMILARITY = 0.45;
export const MAX_PASSAGES = 3;
export const MAX_PRODUCTS = 5;

export type FoundPassage = { document: string; title: string; line: number; content: string; similarity: number };
export type FoundProduct = { productId: number; name: string; category: string; description: string; listPrice: number; similarity: number };

const round = (n: number) => Math.round(n * 1000) / 1000;

// The three nearest rules, whatever their similarity. The eval uses this to see scores around the threshold.
// Once an HNSW index is in use it returns a fixed number of candidates for ALL companies and row-level
// security then drops other companies' rows, which could leave a small company with fewer than k results.
// Iterative scan makes the index keep looking until k rows pass. LOCAL: only for this transaction, which
// matters because Hyperdrive reuses the connection.
async function useIterativeScan(client: Client): Promise<void> {
  await client.query("SET LOCAL hnsw.iterative_scan = strict_order");
}

export async function nearestPassages(client: Client, orgId: string, vector: number[]): Promise<FoundPassage[]> {
  await useIterativeScan(client);
  const { rows } = await client.query<{ document: string; title: string; line: number; content: string; similarity: number }>(
    `SELECT p.document_id AS document, d.title, p.line, p.content, 1 - (p.embedding <=> $1::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $2
      ORDER BY p.embedding <=> $1::vector
      LIMIT $3`,
    [toVectorLiteral(vector), orgId, MAX_PASSAGES],
  );
  return rows.map((r) => ({ ...r, similarity: round(Number(r.similarity)) }));
}

export async function searchPassages(client: Client, orgId: string, vector: number[]): Promise<FoundPassage[]> {
  return (await nearestPassages(client, orgId, vector)).filter((r) => r.similarity >= MIN_SIMILARITY);
}

export async function searchProducts(client: Client, orgId: string, vector: number[]): Promise<FoundProduct[]> {
  await useIterativeScan(client);
  const { rows } = await client.query<{ product_id: number; name: string; category: string; description: string; list_price: string; similarity: number }>(
    `SELECT p.product_id, p.name, c.name AS category, p.description, p.list_price, 1 - (p.description_embedding <=> $1::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $2 AND p.description_embedding IS NOT NULL
      ORDER BY p.description_embedding <=> $1::vector
      LIMIT $3`,
    [toVectorLiteral(vector), orgId, MAX_PRODUCTS],
  );
  return rows
    .map((r) => ({ productId: r.product_id, name: r.name, category: r.category, description: r.description, listPrice: Number(r.list_price), similarity: round(Number(r.similarity)) }))
    .filter((r) => r.similarity >= MIN_SIMILARITY);
}

// Replaces a company's document with a new version, whole: the old passages go with the old
// document (ON DELETE CASCADE) and the new ones are inserted in the same transaction, so a search
// never sees half of each version, and a failure leaves the old version untouched.
export async function replaceDocument(
  client: Client,
  orgId: string,
  documentId: string,
  title: string,
  passages: { line: number; content: string }[],
  vectors: number[][],
): Promise<{ replaced: boolean }> {
  const { rowCount } = await client.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  await client.query("INSERT INTO policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)", [orgId, documentId, title]);
  for (const [i, passage] of passages.entries()) {
    await client.query(
      "INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5::vector)",
      [orgId, documentId, passage.line, passage.content, toVectorLiteral(vectors[i])],
    );
  }
  return { replaced: (rowCount ?? 0) > 0 };
}
