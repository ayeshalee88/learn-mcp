-- 0001: the business schema.
--
-- Business data lives in Neon from step 5 on, in its own schema, never in D1.
-- D1 holds sign-in data only, so a migration here can never lock a table that
-- authentication depends on.
--
-- The tables themselves arrive in the next migrations, one normal form at a
-- time, so each change is applied once and in order (see scripts/migrate.ts).

create schema if not exists sales;

comment on schema sales is
  'Stockroom business data: customers, products, orders and order lines, one row per company (org_id).';
