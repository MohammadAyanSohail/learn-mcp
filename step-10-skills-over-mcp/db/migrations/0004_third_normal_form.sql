-- 0004: Third normal form (3NF), and the tables the MCP server reads from now on.
--
-- Rule: 2NF, and no non-key column depends on another non-key column (no transitive dependency).
-- Two remain after 0003:
--   staging.orders_2nf:      order_number -> customer_name -> customer_email, customer_city
--   staging.order_lines_2nf: line -> product_name -> product_category
-- So a customer's email and city are still repeated on every order, and a product's category on
-- every line. Fix: give customers, products and categories their own tables, and point to them.
--
-- Every row belongs to one company (org_id), and the company is part of every key (book lesson
-- 19.7). Foreign keys include org_id too, so a row can only ever point at a row of its own company.
-- org_id is the Better Auth organization id. It lives in D1, so there is no foreign key to it here.
-- The sample data goes to the demo company, 'demo'; scripts/seed-company.ts copies it to yours.

CREATE TABLE categories (
  org_id      text    NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id      text    NOT NULL,
  product_id  integer NOT NULL,
  category_id integer NOT NULL,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  list_price  numeric(10, 2) NOT NULL CHECK (list_price > 0), -- today's price, for new orders
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE customers (
  org_id      text    NOT NULL,
  customer_id integer NOT NULL,
  name        text    NOT NULL CHECK (length(trim(name)) > 0),
  email       text    NOT NULL CHECK (email LIKE '%_@_%'),
  city        text    NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE orders (
  org_id       text    NOT NULL,
  order_id     integer NOT NULL,
  order_number text    NOT NULL,
  customer_id  integer NOT NULL,
  order_date   date    NOT NULL,
  PRIMARY KEY (org_id, order_id),
  UNIQUE (org_id, order_number),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE order_items (
  org_id     text    NOT NULL,
  order_id   integer NOT NULL,
  line_no    integer NOT NULL CHECK (line_no > 0),
  product_id integer NOT NULL,
  quantity   integer NOT NULL CHECK (quantity > 0),
  -- A copy of the price on the day of the sale, on purpose: list_price changes (it rose 5% on
  -- 1 July), and an old invoice must keep the price the customer actually paid.
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- Lookups the business questions will need: an order's lines, a customer's orders, sales by date.
CREATE INDEX order_items_product_idx ON order_items (org_id, product_id);
CREATE INDEX orders_customer_idx ON orders (org_id, customer_id);
CREATE INDEX orders_date_idx ON orders (org_id, order_date);

-- ---- Move the data in from the 2NF staging tables ----

INSERT INTO categories (org_id, category_id, name)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY product_category), product_category
FROM (SELECT DISTINCT org_id, product_category FROM staging.order_lines_2nf) c;

-- list_price is the latest price the product sold at.
INSERT INTO products (org_id, product_id, category_id, name, list_price)
SELECT p.org_id, row_number() OVER (PARTITION BY p.org_id ORDER BY p.product_name), c.category_id, p.product_name, p.latest_price
FROM (
  SELECT DISTINCT ON (l.org_id, l.product_name) l.org_id, l.product_name, l.product_category, l.unit_price AS latest_price
  FROM staging.order_lines_2nf l
  JOIN staging.orders_2nf o USING (org_id, order_number)
  ORDER BY l.org_id, l.product_name, o.order_date DESC
) p
JOIN categories c ON c.org_id = p.org_id AND c.name = p.product_category;

-- One row per customer. The spreadsheet gave Karachi Foods two cities (a typing error on a few
-- rows); a customer can only have one, so keep the city most of its orders show.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, row_number() OVER (PARTITION BY org_id ORDER BY customer_name), customer_name, customer_email,
       mode() WITHIN GROUP (ORDER BY customer_city)
FROM staging.orders_2nf
GROUP BY org_id, customer_name, customer_email;

INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date)
SELECT o.org_id, row_number() OVER (PARTITION BY o.org_id ORDER BY o.order_number), o.order_number, c.customer_id, o.order_date
FROM staging.orders_2nf o
JOIN customers c ON c.org_id = o.org_id AND c.email = o.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
SELECT l.org_id, o.order_id, l.line_no, p.product_id, l.quantity, l.unit_price
FROM staging.order_lines_2nf l
JOIN orders o ON o.org_id = l.org_id AND o.order_number = l.order_number
JOIN products p ON p.org_id = l.org_id AND p.name = l.product_name;
