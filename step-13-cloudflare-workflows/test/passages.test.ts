import { describe, expect, it } from "vitest";
// The tests run inside the Workers runtime, which has no file system, so Vite reads the policy files.
// @ts-expect-error import.meta.glob is Vite's; the tests are bundled by Vite
const files = import.meta.glob("../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
import { checkVectors, cosineSimilarity, EMBEDDING_DIMENSIONS, fakeEmbedding, splitRules } from "../src/passages";
import { embed } from "../src/embed";

describe("splitRules", () => {
  it("makes one passage per numbered rule and keeps the rule number as the line", () => {
    const passages = splitRules("# Title\n1. First rule.\n2. Second rule.\n");
    expect(passages).toEqual([{ line: 1, content: "First rule." }, { line: 2, content: "Second rule." }]);
  });
  it("refuses text that is not a clean numbered list", () => {
    expect(() => splitRules("just a paragraph")).toThrow(/Cannot split/);
    expect(() => splitRules("1. a\n3. c")).toThrow(/numbered 1, 2, 3/);
    expect(() => splitRules("# only a title")).toThrow(/No numbered rules/);
    expect(() => splitRules("1. " + "x".repeat(1001))).toThrow(/1,000/);
  });
  it("splits every seed policy file", () => {
    expect(Object.keys(files)).toHaveLength(6);
    for (const text of Object.values(files)) expect(splitRules(text).length).toBeGreaterThanOrEqual(5);
  });
});

describe("checkVectors", () => {
  const good = () => new Array(EMBEDDING_DIMENSIONS).fill(0.1);
  it("accepts exactly one 1,024-number vector per text", () => {
    expect(checkVectors([good()], 1)).toHaveLength(1);
  });
  it("fails loudly on a wrong count, size or value", () => {
    expect(() => checkVectors([good()], 2)).toThrow(/Expected 2/);
    expect(() => checkVectors([[1, 2, 3]], 1)).toThrow(/1024 numbers/);
    expect(() => checkVectors([[...good().slice(1), Number.NaN]], 1)).toThrow(/1024 numbers/);
    expect(() => checkVectors(undefined, 1)).toThrow(/Expected 1/);
  });
});

describe("the test embedder", () => {
  it("is deterministic, 1,024 numbers long and selected by EMBEDDER=fake", async () => {
    const [a] = await embed(["Can I give a newcomer 15% off?"]);
    const [b] = await embed(["Can I give a newcomer 15% off?"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
  });
  it("puts texts that share words closer than texts that do not", () => {
    const q = fakeEmbedding("discount for a new customer");
    expect(cosineSimilarity(q, fakeEmbedding("a new customer gets a discount"))).toBeGreaterThan(cosineSimilarity(q, fakeEmbedding("refunds for damaged goods")));
  });
  it("refuses empty text", async () => {
    await expect(embed(["  "])).rejects.toThrow(/empty/);
  });
});
