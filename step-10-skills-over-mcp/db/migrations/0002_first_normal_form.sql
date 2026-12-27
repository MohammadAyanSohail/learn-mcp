-- 0002: First normal form (1NF).
--
-- Rule: every cell holds one value, and every row can be told apart by a key.
-- Broken in staging.flat_sales by product_name (and product_category) on the 8 rows that list
-- several products in one cell, with no unit price. Those rows cannot be searched, priced or
-- totalled per product. Also, nothing in the spreadsheet says which line of an order a row is.
--
-- Fix: one row per product per order line, with a key of (org_id, order_number, line_no).

CREATE TABLE staging.order_lines_1nf (
  org_id           text    NOT NULL,
  order_number     text    NOT NULL,
  line_no          integer NOT NULL CHECK (line_no > 0),
  order_date       date    NOT NULL,
  customer_name    text    NOT NULL,
  customer_email   text    NOT NULL,
  customer_city    text    NOT NULL,
  product_name     text    NOT NULL,
  product_category text    NOT NULL,
  unit_price       numeric(10, 2) NOT NULL CHECK (unit_price > 0),
  quantity         integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_number, line_no)
);

-- Rows that were already one product per line: number the lines within each order.
INSERT INTO staging.order_lines_1nf
SELECT org_id, order_number,
       row_number() OVER (PARTITION BY org_id, order_number ORDER BY row_id),
       order_date, customer_name, customer_email, customer_city,
       product_name, product_category, unit_price, quantity
FROM staging.flat_sales
WHERE product_name NOT LIKE '%,%';

-- Rows with a list in one cell: split the list into one line per product. The spreadsheet had no
-- price for these, so take the price the same product sold at on other rows in the same half of the
-- year (prices rose on 1 July), and its category from those rows. The quantity applied to each product.
INSERT INTO staging.order_lines_1nf
SELECT f.org_id, f.order_number, item.line_no::integer,
       f.order_date, f.customer_name, f.customer_email, f.customer_city,
       item.product_name,
       (SELECT max(p.product_category) FROM staging.flat_sales p
         WHERE p.org_id = f.org_id AND p.product_name = item.product_name),
       (SELECT max(p.unit_price) FROM staging.flat_sales p
         WHERE p.org_id = f.org_id AND p.product_name = item.product_name
           AND (p.order_date >= DATE '2026-07-01') = (f.order_date >= DATE '2026-07-01')),
       f.quantity
FROM staging.flat_sales f
CROSS JOIN LATERAL unnest(string_to_array(f.product_name, ', ')) WITH ORDINALITY AS item (product_name, line_no)
WHERE f.product_name LIKE '%,%';
