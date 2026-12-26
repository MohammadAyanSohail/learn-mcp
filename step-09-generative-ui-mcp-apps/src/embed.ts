import { env } from "cloudflare:workers";
import { checkVectors, EMBEDDING_MODEL, fakeEmbedding } from "./passages";

// Bge-m3 accepts a batch of texts; keep batches small so one call never gets too large.
const BATCH = 50;

// Turns texts into vectors, one per text, in order. Used for questions and for new passages, always
// with the same model (see EMBEDDING_MODEL). EMBEDDER=fake (set only in the test config) swaps in a
// deterministic embedder, so tests and CI need no network and no Cloudflare login.
export async function embed(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.some((t) => t.trim() === "")) throw new Error("Cannot embed empty text.");
  if ((env.EMBEDDER as string) === "fake") return checkVectors(texts.map(fakeEmbedding), texts.length);

  const vectors: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    // The generated model types are broader than the one field we read, so check it ourselves.
    const result = (await env.AI.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
    vectors.push(...checkVectors(result.data, batch.length));
  }
  return vectors;
}
