// Scoring for the retrieval question set (evals/retrieval.json). Pure, so the Node script that uses
// the real model and the CI test that uses the test embedder score exactly the same way.

export type Expectation = { document: string; line: number } | "abstain";
export type EvalQuestion = { company: string; question: string; expect: Expectation };
export type Hit = { document: string; line: number; similarity: number };
export type Floors = { found: number; abstained: number };

export type Score = {
  answerable: number;
  found: number; // answerable questions whose expected rule is in the top three AND at or above the threshold
  offTopic: number;
  abstained: number; // off-topic questions where every nearest rule is below the threshold
  foundRate: number;
  abstainRate: number;
};

// hits[i] are the three nearest passages for questions[i], before any threshold is applied.
// Applying the threshold here is what the real tool does, so a threshold that is too high loses
// "found" and one that is too low loses "abstained". The threshold is a trade between the two.
export function score(questions: EvalQuestion[], hits: Hit[][], threshold: number): Score {
  let answerable = 0, found = 0, offTopic = 0, abstained = 0;
  questions.forEach((q, i) => {
    const kept = hits[i].filter((h) => h.similarity >= threshold);
    if (q.expect === "abstain") {
      offTopic++;
      if (kept.length === 0) abstained++;
    } else {
      answerable++;
      const want = q.expect;
      if (kept.some((h) => h.document === want.document && h.line === want.line)) found++;
    }
  });
  return { answerable, found, offTopic, abstained, foundRate: found / answerable, abstainRate: abstained / offTopic };
}

export function checkFloors(s: Score, floors: Floors): string[] {
  const problems: string[] = [];
  if (s.foundRate < floors.found) problems.push(`found in top three ${pct(s.foundRate)} is below the floor ${pct(floors.found)}`);
  if (s.abstainRate < floors.abstained) problems.push(`correct abstentions ${pct(s.abstainRate)} is below the floor ${pct(floors.abstained)}`);
  return problems;
}

export const pct = (n: number) => `${Math.round(n * 100)}%`;
