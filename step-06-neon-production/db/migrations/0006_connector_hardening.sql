-- 0006: close the gaps row-level security does not cover.
--
-- Row-level security filters rows, not authority over objects. Lesson 19.10
-- lists the ways a connector can still step around a policy:
--   * a SECURITY DEFINER function runs with its owner's rights, and PostgreSQL
--     grants EXECUTE on new functions to PUBLIC by default;
--   * a view without security_invoker reads its tables with the view owner's
--     rights, so the caller's policies never run;
--   * a materialized view holds a copy of the rows and has no policies at all;
--   * TRUNCATE removes every row without consulting any policy (already
--     revoked in 0005; restated here so a later grant cannot quietly add it).
--
-- 0005 already limits the connector to USAGE on the two schemas, with no
-- CREATE, and grants table rights explicitly. This migration makes the
-- function and view rules explicit too, and sets default privileges so a
-- future migration that forgets them does not reopen the gap.
--
-- Default privileges must be changed globally (without `IN SCHEMA`):
-- PostgreSQL adds per-schema default privileges to the built-in global
-- defaults, so a per-schema REVOKE cannot remove the built-in PUBLIC EXECUTE
-- on new functions. Only a global rule can.

-- Functions: no role may execute a function in sales or staging unless a
-- migration grants it by name. Revoking from PUBLIC matters because every role
-- (including the connector) inherits PUBLIC's privileges.
revoke execute on all functions in schema sales from public, stockroom_connector;
revoke execute on all functions in schema staging from public, stockroom_connector;

alter default privileges
  revoke execute on functions from public, stockroom_connector;

-- Views and materialized views: remove any existing access, then keep future
-- tables and views owned by this role from being granted to the connector by
-- default. A migration that intentionally exposes a view must grant it and
-- mark it WITH (security_invoker = true); a materialized view is never safe to
-- grant because policies do not apply to it.
revoke all on all tables in schema sales from public, stockroom_connector;
revoke all on all tables in schema staging from public, stockroom_connector;

-- Re-grant only what the connector needs. This repeats 0005's grants because
-- the revoke above also removed the five sales tables and the staging sheet.
grant select, insert, update, delete on
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items
to stockroom_connector;
grant select on table staging.flat_sales to stockroom_connector;

alter default privileges
  revoke all on tables from public, stockroom_connector;

-- TRUNCATE is outside row-level security. The owner still needs to alter and
-- drop tables for migrations, but neither the owner, the connector nor PUBLIC
-- may empty a business table in one statement.
revoke truncate on table
  sales.customers,
  sales.categories,
  sales.products,
  sales.orders,
  sales.order_items,
  staging.flat_sales
from stockroom_connector, current_user, public;
