Live MCP URL: https://learn-mcp-step-06.aleeayesha929.workers.dev/mcp
Route: FDE Hackathon
Hours: in class 0 · at home 3.6 · total 3.6

# Step 06 notes

## Row-level security and the gaps around it

Every business table (`sales.customers`, `sales.categories`, `sales.products`,
`sales.orders`, `sales.order_items` and `staging.flat_sales`) has row-level
security enabled and forced, with a `tenant_isolation` policy for all roles.
`USING` and `WITH CHECK` both compare `org_id` with
`current_setting('app.tenant_id', true)`, so a missing company fails closed and
sees no rows. The Worker's tools run through `forTenant(orgId, fn)` in
`src/db.ts`: it opens a transaction, sets `app.tenant_id` with
`set_config(..., $1, true)` using the verified caller's company, runs the
queries and commits (or rolls back on error). Because `FORCE` also applies to
the owner, the owner-side scripts (`scripts/migrate.ts`, `db/seed-company.mjs`
and `db/anomalies.mjs`) set the same transaction-local company before touching
business rows.

The connector role `stockroom_connector` has DML on the five `sales` tables and
`SELECT` only on `staging.flat_sales`, no `CREATE` on either schema, no
`BYPASSRLS`, and no `TRUNCATE`. Migration
`0006_connector_hardening.sql` closes the remaining lesson 19.10 gaps:

- **Functions:** execute is revoked on existing functions in `sales` and
  `staging`, and the default privileges are revoked **globally** (not
  `IN SCHEMA`), because PostgreSQL adds per-schema defaults to the built-in
  global defaults and a per-schema `REVOKE` cannot remove the built-in
  `PUBLIC` execute on new functions.
- **Views and materialized views:** table privileges are revoked and not
  granted by default; only the six business tables are granted back. A future
  view must be granted explicitly and use `security_invoker = true`; a
  materialized view is never granted because policies do not apply to it.
- **`TRUNCATE`:** revoked from the connector, `PUBLIC` and the owner, since
  row-level security does not cover it.
- **Logs and errors:** `src/db.ts` logs only a short error label (code or
  error class), never a PostgreSQL message or `detail` that can echo row
  values. `forTenant` also re-throws only `Database query failed (code ...)`
  instead of the raw PostgreSQL error, and tool handlers return generic errors
  for database failures. Missing rows and other companies' rows produce
  identical "not found" answers.

`test/db.test.ts` checks the catalog and active behavior for these gaps,
including test-only probes created after the migrations in
`test/global-setup.ts`: a `SECURITY DEFINER` function, a view without
`security_invoker`, and a materialized view. The connector is refused all
three. A failed unique insert also proves the row value does not reach
`console.error` or the error thrown out of `forTenant`.

## Hyperdrive, pooling and caching

**What pooling changes.** Workers are short-lived, and many of them can handle
requests at the same moment, so each request opening its own Postgres connection
would quickly exhaust Neon's connection limit. Hyperdrive keeps a pool of ready
connections in front of Neon and hands one to each request, so a tool call reuses a
connection instead of paying to open a new one. Because a pooled connection is shared
between requests, it must not carry one company's `app.tenant_id` into the next
request, which is why `set_config(..., true)` sets it for the current transaction
only (book lesson 19.9).

**Why query caching is off.** Hyperdrive's query cache keys on the SQL text, not on
the company set in the transaction, so two companies running the same query could
match the same cached result. Row-level security filters rows only when Postgres
actually runs the query; a cached result never reaches Postgres, so a cache that
cannot see `app.tenant_id` could hand one company another's rows. Query caching is
therefore turned off in this step's Hyperdrive config (book lesson 19.10).

## Which check catches which bug

The data matrix is `test/data-matrix.test.ts`. It acts as a small test company
(`test-matrix-company`) against the demo company (`stockroom-demo`): it checks
every business table directly and every sales tool, asserting both that its own
rows are visible and that no demo row, order, customer, product or category
leaks. Table write probes run in savepoints that are always rolled back, so a
planted bug cannot leave a stray row behind.

1. **Bug: a policy whose `WITH CHECK` is `true`.** Planted on `sales.orders`
   by changing its policy's `WITH CHECK` to `true`, then ran
   `test/data-matrix.test.ts`. The matrix failed in
   `cannot change another company's rows or write rows for its org_id` with
   `insert sales.orders for demo: expected true to be false`, because the
   insert for `stockroom-demo` succeeded. The savepoint rolled it back, and the
   policy was reverted. **Caught by:** the data matrix's write probes.

2. **Bug: a query outside `forTenant`.** Planted by changing `listOrders` from
   `forTenant(orgId, ...)` to `withDatabase(...)`, so no `app.tenant_id` was
   set. The matrix failed in
   `returns only the matrix company's rows from every read tool` with
   `expected [] to have a length of 1`: row-level security failed closed and
   hid even the matrix company's own order. This is why the matrix checks the
   positive side (own rows visible), not only the absence of leaks. The change
   was reverted. **Caught by:** the data matrix's read-tool checks.

3. **Bug: a tool query with no `org_id` in its `WHERE` clause.** Planted in
   `listOrders` by changing the main query's filter to `where true` and
   dropping `orgId` from that query's parameter list, so the query ran cleanly
   inside `forTenant` with no company filter in its SQL. The data matrix
   **passed all four tests**: row-level security still hid the demo company's
   rows and returned only the matrix company's own row. This is the bug the
   matrix cannot see. `test/query-check.test.ts` failed with
   `business query must filter by org_id = $1` and named the `listOrders`
   query. The query check scans the SQL template literals in `src/sales.ts`
   that touch a business table and requires each read to filter by
   `org_id = $1` (and each insert to write `org_id`). The change was reverted.
   **Caught by:** the query check, not the data matrix.

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 A, 7 D, 8 C, 9 C, 10 B, 11 A, 12 D, 13 D, 14 B, 15 C

## Reflection

- What I learned: A database can keep companies apart on its own. With forced row-level security (USING and WITH CHECK) and a forTenant transaction that takes the company from the token, a forgotten WHERE clause no longer leaks another company's rows: the lock is on the door, not only on each tool. I also learned why Hyperdrive pools connections for short-lived Workers, and why its query cache has to stay off, since it cannot see the company setting.
- What was hard, and how I got past it: A role made in the Neon console arrives with BYPASSRLS, which silently skips every policy, so I created the connector role in a SQL migration instead and added a test that fails if it ever bypasses. I also lost time to a branch that auto-deleted, mixed-up passwords and .env files, and PowerShell eating the quotes in my Hyperdrive JSON; I got through each by changing one thing at a time and reading the exact error.
- What I will learn next on my own: How to watch slow queries and latency in Neon and Hyperdrive, so I can prove the server stays fast under load as well as safe.
