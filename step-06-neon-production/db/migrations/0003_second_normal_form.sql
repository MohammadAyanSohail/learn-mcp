-- 0003: Second normal form (2NF).
--
-- Rule: 1NF, and every non-key column depends on the whole key, not just part of it.
-- In staging.order_lines_1nf the key is (org_id, order_number, line_no). But order_date,
-- customer_name, customer_email and customer_city depend on (org_id, order_number) alone: every
-- line of SO-1001 repeats the same date and customer. That is a partial dependency.
--
-- Fix: move the order-level columns to their own table keyed by (org_id, order_number), and keep
-- only the line-level columns on the lines.

CREATE TABLE staging.orders_2nf (
  org_id         text NOT NULL,
  order_number   text NOT NULL,
  order_date     date NOT NULL,
  customer_name  text NOT NULL,
  customer_email text NOT NULL,
  customer_city  text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

CREATE TABLE staging.order_lines_2nf (
  org_id           text    NOT NULL,
  order_number     text    NOT NULL,
  line_no          integer NOT NULL,
  product_name     text    NOT NULL,
  product_category text    NOT NULL,
  unit_price       numeric(10, 2) NOT NULL,
  quantity         integer NOT NULL,
  PRIMARY KEY (org_id, order_number, line_no),
  FOREIGN KEY (org_id, order_number) REFERENCES staging.orders_2nf (org_id, order_number)
);

-- DISTINCT works because every line of one order carries the same order-level values.
INSERT INTO staging.orders_2nf
SELECT DISTINCT org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.order_lines_1nf;

INSERT INTO staging.order_lines_2nf
SELECT org_id, order_number, line_no, product_name, product_category, unit_price, quantity
FROM staging.order_lines_1nf;
