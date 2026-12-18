-- 0001: Stockroom's old sales spreadsheet, loaded as-is into one flat table.
--
-- This is the "before" picture for prompt 5. One row per order line, and every row repeats the
-- customer's name, email and city and the product's name, category and price. That repetition is
-- what causes update, insert and delete anomalies, which the normalized tables in later migrations fix.
--
-- The data is generated, not random: the same rows appear on every branch and in every test run.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- the spreadsheet's row number
  org_id           text    NOT NULL DEFAULT 'demo',  -- the company that owns the row; the one column a spreadsheet would not have
  order_number     text    NOT NULL,                 -- e.g. SO-1001; repeats on every line of the same order
  order_date       date    NOT NULL,
  customer_name    text    NOT NULL,
  customer_email   text    NOT NULL,
  customer_city    text    NOT NULL,
  product_name     text    NOT NULL,                 -- sometimes several products in one cell (breaks 1NF)
  product_category text    NOT NULL,
  unit_price       numeric(10, 2),                   -- empty when the cell holds several products
  quantity         integer NOT NULL
);

WITH customers (c, name, email, city) AS (
  VALUES
    (0,  'Karachi Foods',         'orders@karachifoods.example',     'Karachi'),
    (1,  'Lahore Mart',           'buying@lahoremart.example',       'Lahore'),
    (2,  'Indus Traders',         'accounts@industraders.example',   'Hyderabad'),
    (3,  'Capital Grocers',       'purchase@capitalgrocers.example', 'Islamabad'),
    (4,  'Pindi Wholesale',       'orders@pindiwholesale.example',   'Rawalpindi'),
    (5,  'Faisal Distributors',   'ops@faisaldist.example',          'Faisalabad'),
    (6,  'Multan Corner Store',   'owner@multancorner.example',      'Multan'),
    (7,  'Peshawar Provisions',   'orders@peshawarprov.example',     'Peshawar'),
    (8,  'Quetta Cash & Carry',   'buying@quettacc.example',         'Quetta'),
    (9,  'Sialkot Supplies',      'orders@sialkotsupplies.example',  'Sialkot'),
    (10, 'Clifton Convenience',   'manager@cliftonconv.example',     'Karachi'),
    (11, 'Gulberg Fresh',         'orders@gulbergfresh.example',     'Lahore')
),
products (p, name, category, price) AS (
  VALUES
    (0,  'Basmati Rice 5kg',       'Rice & Grains',  2450.00),
    (1,  'Sella Rice 10kg',        'Rice & Grains',  4100.00),
    (2,  'Chakki Atta 10kg',       'Rice & Grains',  1650.00),
    (3,  'Cooking Oil 5L',         'Oil & Ghee',     2950.00),
    (4,  'Banaspati Ghee 1kg',     'Oil & Ghee',      620.00),
    (5,  'Red Chilli Powder 400g', 'Spices',          540.00),
    (6,  'Turmeric Powder 400g',   'Spices',          430.00),
    (7,  'Garam Masala 100g',      'Spices',          310.00),
    (8,  'Black Tea 950g',         'Beverages',      1850.00),
    (9,  'Mango Juice 1L x 12',    'Beverages',      2280.00),
    (10, 'Mineral Water 1.5L x 6', 'Beverages',       540.00),
    (11, 'Dish Soap 1L',           'Household',       480.00),
    (12, 'Laundry Powder 2kg',     'Household',      1120.00),
    (13, 'White Sugar 5kg',        'Baking',          780.00),
    (14, 'Baking Flour 2kg',       'Baking',          390.00)
),
-- 360 orders spread over 2026, with 1 to 3 lines each.
orders AS (
  SELECT n,
         'SO-' || (1000 + n)                     AS order_number,
         DATE '2026-01-01' + ((n - 1) * 364 / 359) AS order_date,
         (n * 7) % 12                            AS c
  FROM generate_series(1, 360) AS n
),
lines AS (
  SELECT o.*, l, (o.n * 7 + l * 4) % 15 AS p, 1 + (o.n * l) % 10 AS quantity
  FROM orders o
  CROSS JOIN LATERAL generate_series(1, 1 + o.n % 3) AS l
)
INSERT INTO staging.flat_sales
  (order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
SELECT ln.order_number,
       ln.order_date,
       cu.name,
       cu.email,
       -- A clerk sometimes typed Karachi Foods' city wrong: the same customer now has two cities.
       CASE WHEN cu.c = 0 AND ln.n % 5 = 0 THEN 'Hyderabad' ELSE cu.city END,
       pr.name,
       pr.category,
       -- Prices went up 5% on 1 July, so the same product has two prices across the year.
       CASE WHEN ln.order_date >= DATE '2026-07-01' THEN round(pr.price * 1.05, 2) ELSE pr.price END,
       ln.quantity
FROM lines ln
JOIN customers cu ON cu.c = ln.c
JOIN products pr ON pr.p = ln.p
-- Orders typed as one row with several products in a single cell, handled below.
WHERE ln.n % 45 <> 0;

-- Every 45th order was typed as a single row with several products in one cell and no unit price:
-- the cell is a list, not one value, which is exactly what 1NF forbids.
INSERT INTO staging.flat_sales
  (order_number, order_date, customer_name, customer_email, customer_city,
   product_name, product_category, unit_price, quantity)
VALUES
  ('SO-1045', DATE '2026-02-14', 'Lahore Mart',         'buying@lahoremart.example',       'Lahore',     'Basmati Rice 5kg, Cooking Oil 5L',           'Rice & Grains, Oil & Ghee', NULL, 4),
  ('SO-1090', DATE '2026-03-31', 'Indus Traders',       'accounts@industraders.example',   'Hyderabad',  'Black Tea 950g, White Sugar 5kg',            'Beverages, Baking',         NULL, 6),
  ('SO-1135', DATE '2026-05-16', 'Pindi Wholesale',     'orders@pindiwholesale.example',   'Rawalpindi', 'Red Chilli Powder 400g, Turmeric Powder 400g, Garam Masala 100g', 'Spices', NULL, 10),
  ('SO-1180', DATE '2026-07-01', 'Multan Corner Store', 'owner@multancorner.example',      'Multan',     'Dish Soap 1L, Laundry Powder 2kg',           'Household',                 NULL, 3),
  ('SO-1225', DATE '2026-08-16', 'Faisal Distributors', 'ops@faisaldist.example',          'Faisalabad', 'Chakki Atta 10kg, Banaspati Ghee 1kg',       'Rice & Grains, Oil & Ghee', NULL, 8),
  ('SO-1270', DATE '2026-10-01', 'Sialkot Supplies',    'orders@sialkotsupplies.example',  'Sialkot',    'Mango Juice 1L x 12, Mineral Water 1.5L x 6', 'Beverages',                 NULL, 5),
  ('SO-1315', DATE '2026-11-16', 'Quetta Cash & Carry', 'buying@quettacc.example',         'Quetta',     'Sella Rice 10kg, White Sugar 5kg',           'Rice & Grains, Baking',     NULL, 2),
  ('SO-1360', DATE '2026-12-31', 'Lahore Mart',         'buying@lahoremart.example',       'Lahore',     'Cooking Oil 5L, Baking Flour 2kg',           'Oil & Ghee, Baking',        NULL, 7);
