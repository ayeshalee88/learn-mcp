-- 0002: first normal form (1NF). One value per cell, and a key that finds a row.
--
-- staging.flat_sales breaks 1NF in four rows: product_name, category,
-- unit_price and quantity each hold a list ("Standing Desk; Monitor Arm"),
-- because the spreadsheet had several products in one merged cell. A list in a
-- cell cannot be summed, filtered or joined, so each product in the list
-- becomes its own row here.
--
-- The sheet also had no way to identify a line: order_id repeats across an
-- order's lines and nothing numbered them. 1NF requires a key, so this table
-- uses (order_id, line_no), and line_no is assigned from the sheet's row order.
--
-- This table is a stepping stone, not the destination. 0003 removes its
-- partial dependencies (2NF) and 0004 removes its transitive ones (3NF).

create table staging.flat_sales_1nf (
  order_id text not null,
  line_no integer not null,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null,
  product_name text not null,
  category text not null,
  unit_price numeric(10, 2) not null,
  quantity integer not null,
  primary key (order_id, line_no)
);

comment on table staging.flat_sales_1nf is
  'staging.flat_sales after 1NF: one product per row, keyed by (order_id, line_no).';

-- unnest() turns each list into rows. Passing four arrays with one WITH
-- ORDINALITY pairs product with its own category, price and quantity and keeps
-- the position in the cell, so "2; 10" stays attached to the right product.
-- A cell with lists of different lengths would pair a value with NULL and fail
-- the NOT NULL checks: loud is right, because that sheet needs a human's eye.
insert into staging.flat_sales_1nf (
  order_id,
  line_no,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category,
  unit_price,
  quantity
)
select
  parts.order_id,
  row_number() over (
    partition by parts.order_id
    order by parts.row_id, parts.part_no
  ),
  parts.order_date,
  parts.customer_name,
  parts.customer_email,
  parts.customer_city,
  parts.product_name,
  parts.category,
  parts.unit_price::numeric(10, 2),
  parts.quantity::integer
from (
  select
    flat.row_id,
    flat.order_id,
    flat.order_date,
    flat.customer_name,
    flat.customer_email,
    flat.customer_city,
    part.product_name,
    part.category,
    part.unit_price,
    part.quantity,
    part.part_no
  from staging.flat_sales flat
  cross join lateral unnest(
    string_to_array(flat.product_name, '; '),
    string_to_array(flat.category, '; '),
    string_to_array(flat.unit_price, '; '),
    string_to_array(flat.quantity, '; ')
  ) with ordinality
    as part(product_name, category, unit_price, quantity, part_no)
) as parts;
