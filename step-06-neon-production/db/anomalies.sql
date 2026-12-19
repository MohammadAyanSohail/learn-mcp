-- The three anomalies of staging.flat_sales (prompt 4). Not a migration: run these by hand.
-- The INSERT and DELETE run inside a transaction that is rolled back, so nothing is changed.

-- Update anomaly: a customer's city is stored on every row, so it can disagree with itself.
SELECT customer_name, customer_city, count(*) AS rows
FROM staging.flat_sales WHERE customer_name = 'Karachi Foods' GROUP BY 1, 2;
-- Changing Lahore Mart's email means rewriting every one of its rows (miss one and it has two emails).
SELECT count(*) AS rows_to_update FROM staging.flat_sales WHERE customer_name = 'Lahore Mart';

-- Insert anomaly: a new product cannot be recorded until someone orders it.
BEGIN;
INSERT INTO staging.flat_sales (product_name, product_category, unit_price)
VALUES ('Green Tea 200g', 'Beverages', 690);  -- fails: order_number, order_date and customer are NOT NULL
ROLLBACK;

-- Delete anomaly: removing a customer's orders also removes the only record of the customer.
BEGIN;
DELETE FROM staging.flat_sales WHERE customer_name = 'Capital Grocers';
SELECT customer_email, customer_city FROM staging.flat_sales WHERE customer_name = 'Capital Grocers'; -- 0 rows
ROLLBACK;
