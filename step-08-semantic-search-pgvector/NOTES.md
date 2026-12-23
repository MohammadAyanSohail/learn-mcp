Live MCP URL: https://learn-mcp-step-08.mayansohail.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

Route: FDE Hackathon
Hours: in class 0 · at home 3 · total 3
Defence video: https://drive.google.com/file/d/1jhT_kyViXIHt3Oi2mrGvlwedKgZeB39D/view

## What I built and how to run it

Step 7's multi-tenant sales server now answers questions by meaning, not only by exact words.

- **Policies as passages.** Each company's policies (discounts, returns, credit terms) are numbered rules, and each rule is one passage with its document and line number. They live in `policy_documents` and `policy_passages` (migration `0009`), with a 1,024-number embedding per passage from `@cf/baai/bge-m3` on Workers AI. Products got a one-sentence `description` and a `description_embedding`.
- **Row-level security on every new table**, forced, with `USING` and `WITH CHECK` on `app.tenant_id`, same as steps 6 and 7. Both the shared database and the retailer's own enterprise database get the same migrations.
- **Tools** (all take no company or user id):
  - `search_sales_policy`: embeds the question, returns up to three passages with document, line and similarity, or `abstained: true` with a message telling the model to say the policies don't cover it.
  - `find_products`: finds products by what they are for.
  - `add_policy_document` (admins only): splits numbered rules into passages, embeds them and replaces the old version of that document in one transaction.
- **Embedding code:** `src/embed.ts` (Worker), `src/passages.ts` (shared splitting, checks and the deterministic test embedder), `src/policy.ts` (the SQL), `scripts/embed.ts` (`npm run embed -- <orgId> <shop|retail>`), policies in `policies/shop` and `policies/retail`.
- **Index:** migration `0010` adds HNSW indexes. At this size Postgres does not use them (EXPLAIN shows the company's key index and a small sort). Searches set `hnsw.iterative_scan` so a small company still gets its three results once the index is in use.
- **Also added:** a "Use a different account" button on the Allow and company pages (`/switch-account`), so a second company can sign in from the same browser without clearing sessions.

Run it: `npm install`, `npm test` (206 tests, with the test embedder, no network), `npm run embed -- <orgId> <shop|retail>` (needs `.env.workers-ai`), `npm run eval:retrieval -- --shop <orgId> --retail <orgId>`, `npm run deploy`.

## My decisions

- **The question and the passages use the same model.** Each model draws its own map of meaning. A mismatch gives no error, only wrong "nearest" results, so the model name is one constant and changing it means re-embedding.
- **Abstain, don't return the nearest.** If nothing is similar enough, the tool returns nothing. The nearest rule to an unrelated question is only the least-bad wrong answer.
- **The company never comes from input.** It comes from the verified token. The guard that makes sure a shop only hears its own 10% is row-level security inside the database, not a `WHERE` the tool could forget.
- **Tests and CI use a fake embedder; tuning uses the real model.** Tests stay fast and free. The threshold is chosen from a real-model run.
- **The Workers AI token is `WORKERS_AI_API_TOKEN`** in a git-ignored `.env.workers-ai`, not `CLOUDFLARE_API_TOKEN`, because `cf` reads that name for deploys.
- **I did not add hybrid search.** For three exact-size product lookups, meaning and words both ranked the right product first, so the question set did not show it helping.
- **Enterprise database reused from step 7** (a new Hyperdrive config, same database), because a second Neon project was not worth it. Step 7's retailer therefore also holds step 8's tables and policies.

## Retrieval results

`evals/retrieval.json`: twelve questions, six per company, five the policies answer and one off-topic each.

- **Real model (`npm run eval:retrieval`):** found in the top three **10 of 10**, correct abstentions **2 of 2**. The expected rules scored 0.64 to 0.83 and the off-topic questions 0.26 to 0.29.
- **Threshold chosen: 0.45.** Every value from 0.30 to 0.60 scored 100% on both numbers, so I took the middle. At 0.65 found dropped to 90%, and at 0.70 to 40%.
- **CI (test embedder):** 60% found (its floor) and 100% abstained. The test embedder only knows shared words, so its "found" ignores the threshold.
- **Weak spots:** only two off-topic questions (a question near the policies' topic would score higher), and product search is not in the eval. For "something for frying and cooking" the products scored 0.52 to 0.58, so Red Chilli Powder ranked above Cooking Oil. A separate product threshold and product questions are the next fix.
- **Cost:** about $0.012 per million tokens for bge-m3 (about $0.0004 per 1,000 policy rules); each vector is about 4.1 KB.

## Tenant isolation

Passages and embeddings are under forced row-level security. `test/policy-search.test.ts` proves it: the shop hears 10% and the retailer, on its own database, hears 5%; searching for the other company's rule word for word returns none of its text, in both directions; and a third company on the shop's database finds nothing. A member's attempt to add a document gets a 403 and writes nothing.

## Practice

Practice: 1 A, 2 D, 3 B, 4 C, 5 B, 6 A, 7 D, 8 C, 9 A, 10 D, 11 D, 12 A, 13 C, 14 A, 15 A

## Reflection

- **What I learned:** I learned that search in a database can be based on meaning rather than just words, and it's called semantic search. A model is used to create a meaning map of 1024 or 768 numbers, and the question gets assigned a position by the same model, and the rules closest to it are the answer. Every answer has a cited line and document as its nametag, and a threshold. There is a boundary around the question, and anything outside it makes the tool say "not covered", which prevents passing the nearest position, hence the threshold. This is because a wrong answer can technically be the nearest vector, and the threshold can be thought of as a 'good enough' factor, or a passing score. Also, this stays safe because the company guard lives inside the database, so each company saw their own answers for the same question.

  
- **What was hard and how I got past it:** It was hard to grasp why results differed for a search for 'something for cooking and frying'. Claude returned Oil, Ghee, and a few spices. ChatGPT returned Oil and Ghee only. Upon investigation, it appeared that each model took the prompt, extracted the query and rewrote it in its own words, and later decided which results to show to the user. It was also hard to choose where to set the threshold, since a few irrelevant questions are not enough to be sure. It was solved by reading the actual scores, and by testing the tool (rules 0.64 to 0.83, off-topic 0.26 to 0.29). 

  
- **What I will learn next on my own:** I will learn to strengthen the threshold by adding harder questions to the 12-question list, so that the threshold is further tested on things close to the polcies. I also want to learn to decide when to use search by meaning vs. search by words, and how an HNSW index supports us when the table has hundreds of thousands of vectors. 
