-- 0010: Approximate nearest-neighbour indexes (HNSW) for the two embedding columns.
--
-- At this size (tens of passages per company) Postgres does NOT use them: it is faster to read the
-- few rows of the company and sort them (see the EXPLAIN in NOTES.md). They are here so the shape is
-- ready for the day a table holds on the order of 100,000 vectors, where an exact scan gets slow.
-- Cost of having them now: every insert updates the graph, and each index adds storage.
--
-- vector_cosine_ops matches the <=> operator the search queries use; an index only helps a query that
-- orders by the same operator. HNSW needs no training data, so it can be built on an empty table.
--
-- The tables are shared by many companies and row-level security filters by company AFTER the index
-- returns its candidates, so a small company can get fewer than 3 rows back. src/policy.ts therefore sets
-- hnsw.iterative_scan, which keeps scanning until enough rows pass the company filter.
CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);
