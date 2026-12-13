-- 0004: third normal form (3NF), owned by a company.
--
-- staging.order_lines_2nf still stores product_name, and category depends on
-- product_name rather than on the line: a product's category is a fact about
-- the product. staging.orders_2nf still stores customer_name, email and city,
-- and the city depends on the customer rather than on the order. Those are
-- transitive dependencies, which 3NF removes: each fact moves to the table for
-- the thing it describes.
--
-- The result is five tables in `sales`. Every row is owned by a company
-- (`org_id`, the tenant from step 4), and every key includes it, so no row can
-- point at another company's row:
--   customers   key (org_id, customer_id)
--   categories  key (org_id, category_id)
--   products    key (org_id, product_id)  -> categories
--   orders      key (org_id, order_id)    -> customers
--   order_items key (org_id, order_id, line_no) -> orders, products
--
-- The sample data is loaded under the demo company below. `npm run db:seed`
-- copies it into a real company so its signed-in users can see it.

-- One company id, written out in each insert below. It is not a Better Auth
-- company: it exists only in Neon, so the sample data has an owner and no real
-- person's company is polluted with it.
--   demo company: stockroom-demo

create table sales.customers (
  org_id text not null,
  customer_id integer not null,
  name text not null,
  email text not null,
  city text not null,
  created_at timestamptz not null default now(),
  primary key (org_id, customer_id),
  unique (org_id, email),
  check (position('@' in email) > 1),
  check (length(btrim(name)) > 0),
  check (length(btrim(city)) > 0)
);

comment on table sales.customers is
  'One row per customer per company. The key starts with org_id, so two companies can both have customer_id 1 without colliding.';

comment on column sales.customers.email is
  'Unique inside a company, not across companies: UNIQUE (org_id, email).';

create table sales.categories (
  org_id text not null,
  category_id integer not null,
  name text not null,
  primary key (org_id, category_id),
  unique (org_id, name),
  check (length(btrim(name)) > 0)
);

comment on table sales.categories is
  'Product categories, one row each, so a rename happens once and every product follows.';

create table sales.products (
  org_id text not null,
  product_id integer not null,
  category_id integer not null,
  name text not null,
  list_price numeric(10, 2) not null,
  primary key (org_id, product_id),
  unique (org_id, name),
  foreign key (org_id, category_id)
    references sales.categories (org_id, category_id)
    on delete restrict,
  check (list_price >= 0),
  check (length(btrim(name)) > 0)
);

comment on table sales.products is
  'The catalogue: name, category and current list price. A sale records its own price on order_items, so changing list_price never rewrites history.';

create table sales.orders (
  org_id text not null,
  order_id text not null,
  customer_id integer not null,
  order_date date not null,
  primary key (org_id, order_id),
  foreign key (org_id, customer_id)
    references sales.customers (org_id, customer_id)
    on delete restrict,
  check (length(btrim(order_id)) > 0)
);

comment on table sales.orders is
  'One row per order. The foreign key includes org_id, so an order can only point at a customer of its own company.';

create table sales.order_items (
  org_id text not null,
  order_id text not null,
  line_no integer not null,
  product_id integer not null,
  quantity integer not null,
  unit_price numeric(10, 2) not null,
  primary key (org_id, order_id, line_no),
  foreign key (org_id, order_id)
    references sales.orders (org_id, order_id)
    on delete restrict,
  foreign key (org_id, product_id)
    references sales.products (org_id, product_id)
    on delete restrict,
  check (quantity > 0),
  check (unit_price >= 0)
);

comment on table sales.order_items is
  'One row per product on an order. unit_price is a copy kept on purpose: it is the price charged at the time of sale.';

comment on column sales.order_items.unit_price is
  'Deliberately repeated from sales.products.list_price at sale time. This is the one 3NF copy the design keeps, because an old invoice must not change when the catalogue price does.';

-- Lookups the tools will make: orders by month, and a product's sales.
create index orders_by_date on sales.orders (org_id, order_date);
create index order_items_by_product on sales.order_items (org_id, product_id);

-- Load the sample data under the demo company.

-- One row per customer. The city comes from their most recent order: the flat
-- sheet recorded Acme Hardware in both Austin and Dallas, and a customer has
-- one address, so the sheet cannot be right about both. Choosing the latest is
-- a rule, not a proof; a real import would ask a person.
insert into sales.customers (org_id, customer_id, name, email, city)
select
  'stockroom-demo',
  row_number() over (order by latest.email),
  latest.name,
  latest.email,
  latest.city
from (
  select distinct on (orders.customer_email)
    orders.customer_email as email,
    orders.customer_name as name,
    orders.customer_city as city
  from staging.orders_2nf orders
  order by orders.customer_email, orders.order_date desc, orders.order_id desc
) as latest;

insert into sales.categories (org_id, category_id, name)
select
  'stockroom-demo',
  row_number() over (order by distinct_categories.name),
  distinct_categories.name
from (
  select distinct category as name from staging.order_lines_2nf
) as distinct_categories;

-- The catalogue. The list price is the one charged on the product's most
-- recent sale, a stand-in for a price list an admin would keep. The 29.99
-- Wireless Mouse sale in July stays 29.99 on that order line.
insert into sales.products (org_id, product_id, category_id, name, list_price)
select
  'stockroom-demo',
  row_number() over (order by latest.name),
  categories.category_id,
  latest.name,
  latest.price
from (
  select distinct on (lines.product_name)
    lines.product_name as name,
    lines.category as category,
    lines.unit_price as price
  from staging.order_lines_2nf lines
  join staging.orders_2nf orders on orders.order_id = lines.order_id
  order by
    lines.product_name,
    orders.order_date desc,
    orders.order_id desc,
    lines.line_no desc
) as latest
join sales.categories categories
  on categories.org_id = 'stockroom-demo'
 and categories.name = latest.category;

insert into sales.orders (org_id, order_id, customer_id, order_date)
select
  'stockroom-demo',
  orders.order_id,
  customers.customer_id,
  orders.order_date
from staging.orders_2nf orders
join sales.customers customers
  on customers.org_id = 'stockroom-demo'
 and customers.email = orders.customer_email;

insert into sales.order_items (
  org_id,
  order_id,
  line_no,
  product_id,
  quantity,
  unit_price
)
select
  'stockroom-demo',
  lines.order_id,
  lines.line_no,
  products.product_id,
  lines.quantity,
  lines.unit_price
from staging.order_lines_2nf lines
join sales.products products
  on products.org_id = 'stockroom-demo'
 and products.name = lines.product_name;
