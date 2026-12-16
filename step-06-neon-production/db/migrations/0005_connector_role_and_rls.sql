-- 0005: a least-privilege connector role and row-level security.
--
-- The Worker reaches Neon through Hyperdrive as `stockroom_connector`, never
-- as the owner role that runs migrations. This role:
--   * can log in, but has no password until the learner sets one outside this
--     migration (so the password is never stored in the repository);
--   * cannot create databases, roles or schemas, cannot replicate, and has
--     NOBYPASSRLS so row-level security always applies to it;
--   * can read and write the five sales tables, and read the flat sheet, but
--     cannot create objects in either schema or TRUNCATE a table.
--
-- Row-level security is enabled AND forced on every business table, including
-- staging.flat_sales, which has no org_id of its own. A policy compares
-- org_id with `app.tenant_id`, set per transaction by the server; when the
-- setting is missing `current_setting(..., true)` returns NULL, so the
-- comparison is false and the query sees no rows (fail closed).
--
-- A role created in the Neon console joins neon_superuser (which has
-- BYPASSRLS), so this migration creates the role with SQL instead. It is
-- written to be safe to run after a test reset, which drops the schemas but
-- leaves the database role in place.

-- Create the role once with every attribute. On a re-run, ALTER enforces the
-- attributes again without touching a password the learner may have set.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'stockroom_connector') then
    create role stockroom_connector login
      nobypassrls
      nosuperuser
      nocreatedb
      nocreaterole
      noreplication
      noinherit;
  end if;
end
$$;

-- NOSUPERUSER is set only at creation: PostgreSQL refuses ALTER ROLE ...
-- NOSUPERUSER unless the current user is a superuser, and Neon's owner role
-- is not one. The role is created non-superuser and never granted superuser.
alter role stockroom_connector with
  login
  nobypassrls
  nocreatedb
  nocreaterole
  noreplication
  noinherit;

-- Connection and schema access. USAGE alone lets the role use objects in
-- `sales` and `staging`; it does not let it CREATE new tables there.
do $$
begin
  execute format('grant connect on database %I to stockroom_connector', current_database());
end
$$;

revoke all on schema sales from stockroom_connector;
grant usage on schema sales to stockroom_connector;
revoke all on schema staging from stockroom_connector;
grant usage on schema staging to stockroom_connector;

-- Table privileges. The five normalized tables accept reads and writes; the
-- staging sheet is read-only because no tool writes to the imported sheet.
revoke all on all tables in schema sales from stockroom_connector;
grant select, insert, update, delete on
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items
to stockroom_connector;

revoke all on table staging.flat_sales from stockroom_connector;
grant select on table staging.flat_sales to stockroom_connector;

-- TRUNCATE is not covered by row-level security, so remove it from both the
-- connector and the table owner. The owner still needs CREATE/ALTER etc. to
-- run migrations, but no role may empty a business table in one statement.
revoke truncate on table
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items,
  staging.flat_sales
from stockroom_connector, current_user;

-- Force row-level security on every business table. The policy is for all
-- roles (not only stockroom_connector), so a future connection role cannot
-- accidentally skip it; FORCE also applies it to the table owner.
alter table sales.customers enable row level security;
alter table sales.customers force row level security;
alter table sales.categories enable row level security;
alter table sales.categories force row level security;
alter table sales.products enable row level security;
alter table sales.products force row level security;
alter table sales.orders enable row level security;
alter table sales.orders force row level security;
alter table sales.order_items enable row level security;
alter table sales.order_items force row level security;
alter table staging.flat_sales enable row level security;
alter table staging.flat_sales force row level security;

-- Policies on the tables that carry org_id. USING filters what a query may
-- read or change; WITH CHECK refuses a write that moves a row to another
-- company.
drop policy if exists tenant_isolation on sales.customers;
create policy tenant_isolation on sales.customers
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on sales.categories;
create policy tenant_isolation on sales.categories
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on sales.products;
create policy tenant_isolation on sales.products
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on sales.orders;
create policy tenant_isolation on sales.orders
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

drop policy if exists tenant_isolation on sales.order_items;
create policy tenant_isolation on sales.order_items
  using (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- staging.flat_sales has no org_id. A row belongs to the caller's company when
-- one of that company's orders has the same order_id. Because sales.orders is
-- itself under RLS, this policy also fails closed when no tenant is set.
drop policy if exists tenant_isolation on staging.flat_sales;
create policy tenant_isolation on staging.flat_sales
  using (
    exists (
      select 1
      from sales.orders orders
      where orders.order_id = flat_sales.order_id
        and orders.org_id = current_setting('app.tenant_id', true)
    )
  )
  with check (
    exists (
      select 1
      from sales.orders orders
      where orders.order_id = flat_sales.order_id
        and orders.org_id = current_setting('app.tenant_id', true)
    )
  );
