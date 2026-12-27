// Measures retrieval with the REAL model: runs evals/retrieval.json against the embedded policies and
// reports, for the threshold in src/policy.ts, how many answerable questions found their rule in the
// top three and how many off-topic questions correctly abstained. It also sweeps the threshold, which
// is how MIN_SIMILARITY is chosen. Run it on your machine (it needs .env.workers-ai); CI runs the
// same scoring with the test embedder instead (test/retrieval-eval.test.ts).
//
//   npm run eval:retrieval -- --shop <orgId> --retail <orgId>
//       [--shop-env .dev.vars] [--retail-env .env.enterprise]
//
// Each company is read from its own database as the owner, with the tenant set as the tools do.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import pg from "pg";
import { checkFloors, pct, score, type EvalQuestion, type Floors, type Hit } from "../src/eval.ts";
import { MIN_SIMILARITY, nearestPassages } from "../src/policy.ts";
import { embedWithWorkersAi } from "./embed.ts";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  const value = i === -1 ? fallback : process.argv[i + 1];
  if (!value) { console.error(`Missing ${name}. Usage: npm run eval:retrieval -- --shop <orgId> --retail <orgId>`); process.exit(1); }
  return value;
};

const companies: Record<string, { orgId: string; envFile: string }> = {
  shop: { orgId: arg("--shop"), envFile: arg("--shop-env", ".dev.vars") },
  retail: { orgId: arg("--retail"), envFile: arg("--retail-env", ".env.enterprise") },
};

const evalSet = JSON.parse(readFileSync("evals/retrieval.json", "utf8")) as { floors: { real: Floors }; questions: EvalQuestion[] };
const vectors = await embedWithWorkersAi(evalSet.questions.map((q) => q.question));

const hits: Hit[][] = [];
for (const [i, q] of evalSet.questions.entries()) {
  const { orgId, envFile } = companies[q.company];
  const client = new pg.Client({ connectionString: parseEnv(readFileSync(envFile, "utf8")).DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    hits.push(await nearestPassages(client, orgId, vectors[i]));
    await client.query("ROLLBACK");
  } finally {
    await client.end();
  }
}

console.log("\nQuestion                                                  expected          top hits (similarity)");
evalSet.questions.forEach((q, i) => {
  const want = q.expect === "abstain" ? "abstain" : `${q.expect.document} ${q.expect.line}`;
  const top = hits[i].map((h) => `${h.document} ${h.line} (${h.similarity.toFixed(2)})`).join(", ");
  console.log(`${q.company.padEnd(6)} ${q.question.slice(0, 50).padEnd(50)} ${want.padEnd(17)} ${top}`);
});

console.log("\nThreshold sweep (found in top three / correct abstentions)");
for (let t = 0.3; t <= 0.701; t += 0.05) {
  const s = score(evalSet.questions, hits, t);
  console.log(`  ${t.toFixed(2)}  found ${s.found}/${s.answerable} (${pct(s.foundRate)})   abstained ${s.abstained}/${s.offTopic} (${pct(s.abstainRate)})${Math.abs(t - MIN_SIMILARITY) < 0.001 ? "   <- MIN_SIMILARITY" : ""}`);
}

const result = score(evalSet.questions, hits, MIN_SIMILARITY);
console.log(`\nAt MIN_SIMILARITY ${MIN_SIMILARITY}: found in top three ${result.found}/${result.answerable}, correct abstentions ${result.abstained}/${result.offTopic}`);
const problems = checkFloors(result, evalSet.floors.real);
if (problems.length) { console.error("FAILED: " + problems.join("; ")); process.exit(1); }
console.log("OK: both numbers meet the floors in evals/retrieval.json.");
