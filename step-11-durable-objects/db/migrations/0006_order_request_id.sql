-- 0006: Let create_order recognise a retry of the same request.
--
-- A model (or the network) can send the same tool call twice: the first call creates the order,
-- the reply gets lost, and the client tries again. Without a check that makes two identical
-- orders. With an optional client_request_id, the second call finds the first order and returns
-- it instead of creating another one (an idempotency key).
--
-- The key is unique per company, not globally: a company can't use it to find or block another
-- company's request. NULLs don't clash, so orders without a key (all the old ones) are fine.
ALTER TABLE orders ADD COLUMN client_request_id uuid;
ALTER TABLE orders ADD CONSTRAINT orders_client_request_unique UNIQUE (org_id, client_request_id);
