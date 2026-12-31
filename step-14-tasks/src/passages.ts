// Pure helpers for policy passages. No Worker imports, so scripts/embed.ts (which runs in Node)
// and the Worker use exactly the same splitting, checking and test embedder.

// The one embedding model. A question must be embedded by the same model as the passages it is
// compared with: two models draw two different "meaning maps", so a position from one is
// meaningless on the other. The query still runs without error and returns nonsense. Changing this
// constant means re-embedding every passage.
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type Passage = { line: number; content: string };

// One passage per numbered rule ("1. Sales staff may..."). The rule's number is its line, so a
// search result can say "discounts, rule 2". Anything that is not a clean 1..n list is refused: a
// half-split document would give the model passages that quietly drop rules.
export function splitRules(text: string): Passage[] {
  const passages: Passage[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(\d{1,3})\.\s+(\S.*)$/.exec(line);
    if (!match) throw new Error(`Cannot split this line into a rule (expected "1. text"): ${line.slice(0, 60)}`);
    const number = Number(match[1]);
    if (number !== passages.length + 1) throw new Error(`Rules must be numbered 1, 2, 3 in order, but found ${number} after ${passages.length}.`);
    if (match[2].length > 1000) throw new Error(`Rule ${number} is longer than 1,000 characters.`);
    passages.push({ line: number, content: match[2] });
  }
  if (passages.length === 0) throw new Error("No numbered rules found.");
  return passages;
}

// Fails loudly unless there is exactly one vector per text and every vector has 1,024 finite numbers.
// A wrong size would otherwise show up much later, as a database error or as search that finds nothing.
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Expected ${expected} embeddings, got ${Array.isArray(vectors) ? vectors.length : "none"}.`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS || !v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Embedding ${i} must be ${EMBEDDING_DIMENSIONS} numbers, got ${Array.isArray(v) ? v.length : typeof v}.`);
    }
  }
  return vectors as number[][];
}

// pgvector reads a vector from text like "[0.1,0.2,...]", sent as a query parameter and cast with ::vector.
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

// A deterministic stand-in for the real model, for unit tests and CI (no network, no login).
// Each word gets a fixed pseudo-random direction and a text is the sum of its words, so texts that
// share words land close together. It is NOT meaning: it cannot tell "refund" from "money back".
// That is why the real model is used to measure and tune the threshold.
export function fakeEmbedding(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let seed = 2166136261;
    for (const ch of word) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619) >>> 0;
    for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; // a small linear congruential generator
      vector[i] += seed / 2 ** 31 - 1;
    }
  }
  const length = Math.hypot(...vector) || 1;
  return vector.map((n) => n / length);
}

// Cosine similarity, 1 minus pgvector's <=> distance. Used by the tests and the eval.
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}
