import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-company";
import { checkFloors, score, type EvalQuestion, type Floors, type Hit } from "../src/eval";
import { embed } from "../src/embed";
import { MIN_SIMILARITY, nearestPassages } from "../src/policy";
import { inTenant } from "../src/tenant";
import evalSet from "../evals/retrieval.json";
import { load } from "./policy-helpers";
import { asEnterpriseOwner, asOwner, signUp } from "./helpers";

// CI's retrieval check: the same question set and scoring as npm run eval:retrieval, but with the
// deterministic test embedder, so it needs no network. It fails if found-in-top-three or correct
// abstentions drop below the 'fake' floors in evals/retrieval.json. The real model is measured on
// your machine; this guards the plumbing: splitting, storage, the SQL, tenant scoping and the threshold.

const questions = evalSet.questions as EvalQuestion[];
let hits: Hit[][];

beforeAll(async () => {
  const shop = await signUp("eval-shop@example.com");
  const retail = await signUp("eval-retail@example.com");
  await env.AUTH_DB.prepare("INSERT INTO tenants (org_id, tier, database_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')").bind(retail.orgId).run();
  await seedCompany(asOwner.HYPERDRIVE.connectionString, shop.orgId, () => {});
  await seedCompany(asEnterpriseOwner.HYPERDRIVE.connectionString, retail.orgId, () => {});
  await load(asOwner, shop.orgId, "shop");
  await load(asEnterpriseOwner, retail.orgId, "retail");
  const where = { shop: { db: asOwner, orgId: shop.orgId }, retail: { db: asEnterpriseOwner, orgId: retail.orgId } } as const;
  const vectors = await embed(questions.map((q) => q.question));
  hits = [];
  for (const [i, q] of questions.entries()) {
    const { db, orgId } = where[q.company as "shop" | "retail"];
    hits.push(await inTenant(db, orgId, (client) => nearestPassages(client, orgId, vectors[i])));
  }
}, 90_000);

const pick = (s: ReturnType<typeof score>) => ({ found: s.found, foundRate: s.foundRate });

describe("the retrieval question set (test embedder)", () => {
  it("has twelve questions, six per company, five answerable and one off-topic each", () => {
    expect(questions).toHaveLength(12);
    for (const company of ["shop", "retail"]) {
      const mine = questions.filter((q) => q.company === company);
      expect(mine).toHaveLength(6);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(1);
    }
  });

  it("meets the CI floors for found-in-top-three and correct abstentions", () => {
    // The test embedder only knows shared words, so most natural questions score under the real threshold.
    // For CI, "found" therefore ignores the threshold (is the right rule in the top three at all?), while
    // abstentions use the real MIN_SIMILARITY. The real model checks both with the real threshold.
    const result = { ...score(questions, hits, MIN_SIMILARITY), ...pick(score(questions, hits, 0)) };
    expect(checkFloors(result, evalSet.floors.fake as Floors)).toEqual([]);
  });
});

describe("the scorer", () => {
  const q: EvalQuestion[] = [
    { company: "shop", question: "a", expect: { document: "d", line: 1 } },
    { company: "shop", question: "b", expect: "abstain" },
  ];
  it("counts a hit only if the expected rule is above the threshold", () => {
    const hits: Hit[][] = [[{ document: "d", line: 1, similarity: 0.6 }], [{ document: "d", line: 2, similarity: 0.3 }]];
    expect(score(q, hits, 0.45)).toMatchObject({ foundRate: 1, abstainRate: 1 });
    expect(score(q, hits, 0.7).foundRate).toBe(0); // a threshold that is too high loses real answers
    expect(score(q, hits, 0.2).abstainRate).toBe(0); // one that is too low answers questions it should not
  });
  it("reports a failure when a number drops below its floor", () => {
    expect(checkFloors({ answerable: 5, found: 4, offTopic: 1, abstained: 1, foundRate: 0.8, abstainRate: 1 }, { found: 1, abstained: 1 })).toHaveLength(1);
  });
});
