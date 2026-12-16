-- 0003: second normal form (2NF). Every fact depends on the whole key.
--
-- In staging.flat_sales_1nf the key is (order_id, line_no). Two kinds of fact
-- live there: the order (its date, and who placed it) and the line (which
-- product, how many, at what price).
--
-- customer_name, customer_email and customer_city depend on order_id alone,
-- which is only part of the composite key. That is a partial dependency, and
-- 2NF splits it out: one row per order in staging.orders_2nf, and the line
-- details stay in staging.order_lines_2nf, whose key is still the whole line.
--
-- The customer is still repeated once per order here (not once per line), so
-- the update anomaly is smaller but not gone: an address change still has to
-- touch every order. 0004 removes that transitive dependency (3NF).

create table staging.orders_2nf (
  order_id text primary key,
  order_date date not null,
  customer_name text not null,
  customer_email text not null,
  customer_city text not null
);

comment on table staging.orders_2nf is
  'One row per order (2NF): the customer facts that depended on order_id alone.';

-- Each line of one order records the same date and customer, because those are
-- facts about the order, not about the line. DISTINCT ON keeps one of them;
-- the anomaly queries in NOTES.md show the sheet agrees within each order.
insert into staging.orders_2nf (
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
)
select distinct on (order_id)
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
from staging.flat_sales_1nf
order by order_id, line_no;

create table staging.order_lines_2nf (
  order_id text not null,
  line_no integer not null,
  product_name text not null,
  category text not null,
  unit_price numeric(10, 2) not null,
  quantity integer not null,
  primary key (order_id, line_no),
  foreign key (order_id) references staging.orders_2nf (order_id) on delete cascade
);

comment on table staging.order_lines_2nf is
  'One row per order line (2NF): the facts that depend on the whole key (order_id, line_no).';

insert into staging.order_lines_2nf (
  order_id,
  line_no,
  product_name,
  category,
  unit_price,
  quantity
)
select
  order_id,
  line_no,
  product_name,
  category,
  unit_price,
  quantity
from staging.flat_sales_1nf;
