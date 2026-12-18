Live MCP URL: https://learn-mcp-step-05.mayansohail.workers.dev/mcp

# Step 05 notes: from a flat spreadsheet to 3NF

Stockroom's sales used to live in one spreadsheet. Migration `0001_flat_sales.sql` loads it as-is into
`staging.flat_sales`: 720 rows, 360 orders in 2026, 12 customers and 15 products, one row per order line,
with the customer and product details repeated on every row. `db/anomalies.sql` shows what goes wrong:

- **Update anomaly:** Karachi Foods' city is Karachi on 24 rows and Hyderabad on 4, because it is stored 28 times. Changing Lahore Mart's email means rewriting 62 rows.
- **Insert anomaly:** a new product (Green Tea 200g) can't be recorded until someone orders it: the row needs an order number, date and customer.
- **Delete anomaly:** deleting Capital Grocers' 28 rows also deletes the only record of their email and city.

The root cause is the design, not the clerks: one fact is stored in many places, so the copies can disagree.

## 1NF: one value per cell (`0002_first_normal_form.sql`)

- **Rule:** every cell holds a single value, and every row can be identified by a key.
- **What broke it:** `product_name` and `product_category` on 8 rows held a list ("Basmati Rice 5kg, Cooking Oil 5L"), with no `unit_price`. And no column said which line of an order a row was.
- **Fix:** `staging.order_lines_1nf`, one row per product, keyed by `(org_id, order_number, line_no)`. The lists were split into separate lines (720 rows became 729); each split line took the price the same product sold at in the same half of the year, and its category from the other rows.

## 2NF: no partial dependencies (`0003_second_normal_form.sql`)

- **Rule:** 1NF, and every non-key column depends on the whole key.
- **What broke it:** the key is `(org_id, order_number, line_no)`, but `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `(org_id, order_number)` alone. Every line of an order repeated them.
- **Fix:** `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf` (only line-level columns), joined by a foreign key on `(org_id, order_number)`.

## 3NF: no transitive dependencies (`0004_third_normal_form.sql`)

- **Rule:** 2NF, and no non-key column depends on another non-key column.
- **What broke it:** in `orders_2nf`, `customer_email` and `customer_city` depend on `customer_name`, not on the order. In `order_lines_2nf`, `product_category` depends on `product_name`, not on the line.
- **Fix:** `customers`, `products` and `categories` get their own tables; `orders` and `order_items` point to them by id. Each customer now has one city: for Karachi Foods we kept the city most of its orders showed (Karachi), which fixes the update anomaly for good.

**Why `order_items.unit_price` is still a copy:** it records the price on the day of the sale. `products.list_price` is today's price, and prices rose 5% on 1 July. If invoices read the current price, every old invoice would change when the price list does. This is a deliberate copy of history, not a dependency on the product.

**Company in every key (book lesson 19.7):** every table has `org_id`, every primary key starts with it, and every foreign key includes it, for example `order_items (org_id, product_id) → products (org_id, product_id)`. So a row can only point at a row of the same company; the database itself refuses a cross-company link. `org_id` is the Better Auth organization id from step 4, which lives in D1, so there is no foreign key to it. The sample data belongs to the `demo` company; `npm run db:seed -- <yourOrgId>` copies it into your own.

**Constraints:** `NOT NULL` on every column, `CHECK` for positive prices, quantities and line numbers and a plausible email, and `UNIQUE (org_id, name)` / `(org_id, email)` / `(org_id, order_number)` so the same customer, product or order number can't be entered twice in one company.

**Proven by tests** (`test/schema.test.ts`, run against a throwaway database): a new product can be added with no order, a customer with orders can't be deleted, an order line can't point at another company's product, a zero quantity is refused, and revenue is the same before and after normalizing.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "has lines"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK
        int product_id PK
        int category_id FK
        text name "UNIQUE per company"
        numeric list_price "CHECK > 0"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    orders {
        text org_id PK
        int order_id PK
        text order_number "UNIQUE per company"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK
        int line_no PK
        int product_id FK
        int quantity "CHECK > 0"
        numeric unit_price "price on the day of sale"
    }
```



# Reflection:

- **What I learned:** How to and why use a separate database for business data using Neon Postgres, how to design tables with NF1, NF2, and NF3. In table designing, messy data showed initially, that a customer, Karachi Foods, had two cities, Karachi and Hyderabad. Assuming that each customer had one branch in one city, this would be wrong. However, creating separate tables and linking them together forces one city to be used, in this case, Karachi only. The same happened for orders. Each order used to be mixed up, but then it was separated into orders for each customer, each order containing separate lines for each product, linked. This process is called normalization.

- **What was hard and how I got past it:** It was hard to understand why we should use separate tables for each category and how they would link together, but using Claude as my guide helped me understand it visually, using diagrams. I also raised the question "What if a customer with the same brand has two branches in different cities?", the fix to which I guessed was adding another table for cities, but then Claude corrected me and said that it would be more suitable to add a separate table for branches, not cities, since a city is a common value. A branch has its own address/contact details.

- **What I will learn next on my own:** I am curious to learn about how an index makes top customers faster and how to see it with EXPLAIN. Also, I'd like to learn about when a real life company would not normalize on purpose, and how to add live data to the branches without affecting past orders.
