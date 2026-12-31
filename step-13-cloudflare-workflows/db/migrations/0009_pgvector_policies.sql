-- 0009: Search by meaning (book lessons 19.13 to 19.16).
--
-- Adds the pgvector extension, each company's policy documents split into one passage per rule, and
-- a description plus an embedding for every product. Embeddings are 1,024 numbers because the model
-- is @cf/baai/bge-m3. Documents and queries must come from that same model, so changing the model
-- means re-embedding everything.

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document a company has (discounts, returns, credit terms).
CREATE TABLE policy_documents (
  org_id       text NOT NULL,
  document_id  text NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,60}$'),
  title        text NOT NULL CHECK (length(trim(title)) > 0),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. line is the rule's number in its document, so an answer can cite "returns, rule 3".
-- The company is in the key and in the foreign key, so a passage can never belong to another company's document.
-- Deleting a document deletes its passages, which is how add_policy_document replaces a version.
CREATE TABLE policy_passages (
  org_id       text    NOT NULL,
  document_id  text    NOT NULL,
  line         integer NOT NULL CHECK (line > 0),
  content      text    NOT NULL CHECK (length(trim(content)) > 0 AND length(content) <= 1000),
  embedding    vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- No vector index on purpose: a company has a few hundred passages at most, and an exact scan is
-- fast and always finds the true nearest rules. Add HNSW (vector_cosine_ops) when a measured search is slow.

-- Products get a plain sentence and an embedding of it. The embedding is empty until npm run embed fills it.
ALTER TABLE products ADD COLUMN description text;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

UPDATE products SET description = CASE name
  WHEN 'Baking Flour 2kg'        THEN 'Fine white flour in a 2 kg bag for bakeries and home kitchens, used for bread, cakes and pastry.'
  WHEN 'Banaspati Ghee 1kg'      THEN 'Vegetable ghee in a 1 kg pack for frying and cooking rich traditional dishes.'
  WHEN 'Basmati Rice 5kg'        THEN 'Long grain aromatic basmati rice in a 5 kg bag for biryani, pulao and everyday meals.'
  WHEN 'Black Tea 950g'          THEN 'Strong loose black tea leaves in a 950 g pack for brewing chai at home or in a tea stall.'
  WHEN 'Chakki Atta 10kg'        THEN 'Stone-ground whole wheat flour in a 10 kg sack for making rotis and parathas.'
  WHEN 'Cooking Oil 5L'          THEN 'Refined cooking oil in a 5 litre bottle for frying and everyday kitchen use.'
  WHEN 'Dish Soap 1L'            THEN 'Liquid dishwashing soap in a 1 litre bottle that cuts grease on plates and pots.'
  WHEN 'Garam Masala 100g'       THEN 'A 100 g pack of ground warm spice blend added to curries and meat dishes at the end of cooking.'
  WHEN 'Laundry Powder 2kg'      THEN 'Washing powder in a 2 kg pack for cleaning clothes by hand or in a machine.'
  WHEN 'Mango Juice 1L x 12'     THEN 'A case of twelve 1 litre cartons of sweet mango juice, a chilled drink for shops and restaurants.'
  WHEN 'Mineral Water 1.5L x 6'  THEN 'A pack of six 1.5 litre bottles of drinking water for shops, offices and events.'
  WHEN 'Red Chilli Powder 400g'  THEN 'A 400 g pack of hot ground red chilli that adds heat and colour to cooking.'
  WHEN 'Sella Rice 10kg'         THEN 'Parboiled sella basmati rice in a 10 kg bag whose grains stay separate, popular with caterers.'
  WHEN 'Turmeric Powder 400g'    THEN 'A 400 g pack of ground yellow turmeric used to colour and flavour curries.'
  WHEN 'White Sugar 5kg'         THEN 'Refined white sugar in a 5 kg bag for tea, sweets and baking.'
END;

-- The same guard as every business table (0007): a query sees and writes only the current company's rows.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- A new business table needs its own GRANT (0005). products already has one, which covers its new columns.
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO app_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM CURRENT_USER;
