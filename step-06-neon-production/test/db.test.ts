import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { forTenant, withDatabase } from "../src/db";

/**
 * Proof that the Worker can reach Neon through Hyperdrive as the
 * least-privilege connector role, and that row-level security is forced on
 * every business table.
 *
 * These tests only run when the Hyperdrive local connection string is set to a
 * real connector-role URL; otherwise they are skipped and the rest of the
 * suite still runs. The schema itself is reset and migrated by
 * `test/global-setup.ts` before the run.
 */

const connectionString = env.HYPERDRIVE.connectionString;
const databaseConfigured =
  typeof connectionString === "string" &&
  connectionString.startsWith("postgres") &&
  !connectionString.includes("replace-me") &&
  !connectionString.includes("ep-xxx");

const BUSINESS_TABLES = [
  "sales.categories",
  "sales.customers",
  "sales.order_items",
  "sales.orders",
  "sales.products",
  "staging.flat_sales",
];

describe.skipIf(!databaseConfigured)("Neon Postgres from the Worker", () => {
  it("opens a TLS connection and reads the migrated schema", async () => {
    const rows = await withDatabase(async (client) => {
      const result = await client.query<{ schema_name: string }>(
        "select schema_name from information_schema.schemata where schema_name = $1",
        ["sales"],
      );
      return result.rows;
    });

    expect(rows).toEqual([{ schema_name: "sales" }]);
  });

  it("round-trips a parameterized value inside a transaction it rolls back", async () => {
    const note = "O'Brien; drop table sales.orders; --";

    const rows = await withDatabase(async (client) => {
      await client.query("begin");
      try {
        // The Worker's least-privilege role cannot create objects in sales, so
        // prove parameterization with a typed select inside the transaction.
        const result = await client.query<{ note: string }>(
          "select $1::text as note",
          [note],
        );
        return result.rows;
      } finally {
        await client.query("rollback");
      }
    });

    expect(rows).toEqual([{ note }]);
  });

  it("connects as the least-privilege connector role", async () => {
    const role = await withDatabase(async (client) => {
      const result = await client.query<{
        role_name: string;
        rolcanlogin: boolean;
        rolbypassrls: boolean;
        rolsuper: boolean;
        rolcreatedb: boolean;
        rolcreaterole: boolean;
        rolreplication: boolean;
        rolinherit: boolean;
        sales_create: boolean;
        staging_create: boolean;
        orders_select: boolean;
        orders_insert: boolean;
        sheet_select: boolean;
        sheet_insert: boolean;
      }>(
        `select current_user as role_name,
                r.rolcanlogin, r.rolbypassrls, r.rolsuper,
                r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolinherit,
                has_schema_privilege('stockroom_connector', 'sales', 'CREATE') as sales_create,
                has_schema_privilege('stockroom_connector', 'staging', 'CREATE') as staging_create,
                has_table_privilege('stockroom_connector', 'sales.orders', 'SELECT') as orders_select,
                has_table_privilege('stockroom_connector', 'sales.orders', 'INSERT') as orders_insert,
                has_table_privilege('stockroom_connector', 'staging.flat_sales', 'SELECT') as sheet_select,
                has_table_privilege('stockroom_connector', 'staging.flat_sales', 'INSERT') as sheet_insert
           from pg_roles r
          where r.rolname = current_user`,
      );
      return result.rows[0];
    });

    expect(role).toEqual({
      role_name: "stockroom_connector",
      rolcanlogin: true,
      rolbypassrls: false,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
      rolinherit: false,
      sales_create: false,
      staging_create: false,
      orders_select: true,
      orders_insert: true,
      sheet_select: true,
      sheet_insert: false,
    });
  });

  it("allows neither the connector nor the owner to TRUNCATE a business table", async () => {
    const tables = await withDatabase(async (client) => {
      const result = await client.query<{
        table_name: string;
        owner_name: string;
        connector_truncate: boolean;
        owner_truncate: boolean;
      }>(
        `select n.nspname || '.' || c.relname as table_name,
                pg_get_userbyid(c.relowner) as owner_name,
                has_table_privilege('stockroom_connector', c.oid, 'TRUNCATE') as connector_truncate,
                has_table_privilege(pg_get_userbyid(c.relowner), c.oid, 'TRUNCATE') as owner_truncate
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'r'
            and (n.nspname = 'sales'
                 or (n.nspname = 'staging' and c.relname = 'flat_sales'))
          order by 1`,
      );
      return result.rows;
    });

    expect(tables.map((table) => table.table_name)).toEqual(BUSINESS_TABLES);
    for (const table of tables) {
      expect(table.owner_name, table.table_name).not.toBe("");
      expect(table.connector_truncate, table.table_name).toBe(false);
      expect(table.owner_truncate, table.table_name).toBe(false);
    }
  });

  it("enables and forces row-level security on every business table", async () => {
    const tables = await withDatabase(async (client) => {
      const result = await client.query<{
        table_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policy_count: number;
      }>(
        `select n.nspname || '.' || c.relname as table_name,
                c.relrowsecurity,
                c.relforcerowsecurity,
                (select count(*)::int
                   from pg_policies p
                  where p.schemaname = n.nspname
                    and p.tablename = c.relname
                    and p.policyname = 'tenant_isolation') as policy_count
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where c.relkind = 'r'
            and (n.nspname = 'sales'
                 or (n.nspname = 'staging' and c.relname = 'flat_sales'))
          order by 1`,
      );
      return result.rows;
    });

    expect(tables.map((table) => table.table_name)).toEqual(BUSINESS_TABLES);
    for (const table of tables) {
      expect(table.relrowsecurity, table.table_name).toBe(true);
      expect(table.relforcerowsecurity, table.table_name).toBe(true);
      expect(table.policy_count, table.table_name).toBe(1);
    }
  });

  it("fails closed without a tenant and shows a tenant only its own rows", async () => {
    const countRows = async (client: Client) => {
      const result = await client.query<{ orders: number; sheet: number }>(
        `select (select count(*)::int from sales.orders) as orders,
                (select count(*)::int from staging.flat_sales) as sheet`,
      );
      return result.rows[0];
    };

    const withoutTenant = await withDatabase(countRows);
    expect(withoutTenant).toEqual({ orders: 0, sheet: 0 });

    const demo = await forTenant("stockroom-demo", countRows);
    expect(demo?.orders).toBe(64);
    expect(demo?.sheet).toBeGreaterThan(0);

    const other = await forTenant("another-company", countRows);
    expect(other).toEqual({ orders: 0, sheet: 0 });
  });

  it("refuses a write whose org_id is not the caller's company", async () => {
    await expect(
      forTenant("stockroom-demo", async (client) => {
        await client.query(
          `insert into sales.customers (org_id, customer_id, name, email, city)
           values ($1, $2, $3, $4, $5)`,
          ["another-company", 99999, "Other Co", "other@example.com", "Paris"],
        );
      }),
    ).rejects.toThrow(/code 42501/);
  });

  it("keeps SECURITY DEFINER functions, unsafe views and materialized views out of reach", async () => {
    const functions = await withDatabase(async (client) => {
      const result = await client.query<{
        schema_name: string;
        name: string;
        prosecdef: boolean;
        connector_execute: boolean;
        public_execute: boolean;
      }>(
        `select n.nspname as schema_name,
                p.proname as name,
                p.prosecdef,
                has_function_privilege('stockroom_connector', p.oid, 'EXECUTE') as connector_execute,
                has_function_privilege('public', p.oid, 'EXECUTE') as public_execute
           from pg_proc p
           join pg_namespace n on n.oid = p.pronamespace
          where n.nspname in ('sales', 'staging')
             or (p.prosecdef
                 and n.nspname not in ('pg_catalog', 'information_schema')
                 and n.nspname not like 'pg_toast%')
          order by 1, 2`,
      );
      return result.rows;
    });

    const probeFunction = functions.find(
      (row) =>
        row.schema_name === "staging" && row.name === "gap_probe_function",
    );
    expect(probeFunction?.prosecdef).toBe(true);
    for (const row of functions) {
      expect(row.connector_execute, `${row.schema_name}.${row.name}`).toBe(
        false,
      );
      expect(row.public_execute, `${row.schema_name}.${row.name}`).toBe(false);
    }

    // A global default rule (not per-schema) must remove PUBLIC's built-in
    // EXECUTE on future functions; otherwise the probe function above would
    // be executable through PUBLIC the moment it was created.
    const defaultFunctionGrants = await withDatabase(async (client) => {
      const result = await client.query<{ grantee: string }>(
        `select case when a.grantee = 0 then 'PUBLIC'
                     else pg_get_userbyid(a.grantee) end as grantee
           from pg_default_acl d
           cross join lateral aclexplode(d.defaclacl) a
          where d.defaclrole = (
                  select relowner from pg_class
                   where oid = 'sales.orders'::regclass
                )
            and d.defaclnamespace = 0
            and d.defaclobjtype = 'f'`,
      );
      return result.rows.map((row) => row.grantee);
    });
    expect(defaultFunctionGrants.length).toBeGreaterThan(0);
    expect(defaultFunctionGrants).not.toContain("PUBLIC");
    expect(defaultFunctionGrants).not.toContain("stockroom_connector");

    const views = await withDatabase(async (client) => {
      const result = await client.query<{
        schema_name: string;
        name: string;
        kind: string;
        options: string;
        connector_select: boolean;
      }>(
        `select n.nspname as schema_name,
                c.relname as name,
                c.relkind::text as kind,
                coalesce(array_to_string(c.reloptions, ','), '') as options,
                has_table_privilege('stockroom_connector', c.oid, 'SELECT') as connector_select
           from pg_class c
           join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('v', 'm')
            and n.nspname not in ('pg_catalog', 'information_schema')
          order by 1, 2`,
      );
      return result.rows;
    });

    const probeView = views.find((row) => row.name === "gap_probe_view");
    const probeMatview = views.find(
      (row) => row.name === "gap_probe_matview",
    );
    expect(probeView?.connector_select).toBe(false);
    expect(probeMatview?.connector_select).toBe(false);
    for (const view of views) {
      if (!view.connector_select) continue;
      expect(view.kind, view.name).toBe("v");
      expect(view.options, view.name).toContain("security_invoker=true");
    }

    await expect(
      withDatabase((client) =>
        client.query("select * from staging.gap_probe_view"),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withDatabase((client) =>
        client.query("select * from staging.gap_probe_matview"),
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      withDatabase((client) =>
        client.query("select staging.gap_probe_function()"),
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("keeps row values out of logs and errors when a query fails", async () => {
    const logged: string[] = [];
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        logged.push(args.map((arg) => String(arg)).join(" "));
      });
    const secret = "secret-row-value@example.com";
    let thrown = "";

    try {
      await forTenant("test-log-probe", async (client) => {
        await client.query(
          `insert into sales.customers (org_id, customer_id, name, email, city)
           values ($1, 1, 'Probe', $2, 'Nowhere')`,
          ["test-log-probe", secret],
        );
        await client.query(
          `insert into sales.customers (org_id, customer_id, name, email, city)
           values ($1, 2, 'Probe', $2, 'Nowhere')`,
          ["test-log-probe", secret],
        );
      });
      throw new Error("expected the duplicate insert to fail");
    } catch (error) {
      thrown = error instanceof Error ? error.message : String(error);
    } finally {
      spy.mockRestore();
    }

    expect(thrown).toMatch(/code 23505/);
    expect(thrown).not.toContain(secret);
    expect(thrown).not.toMatch(/duplicate key|customers_org_id_email_key/i);
    expect(logged.join(" ")).not.toContain(secret);
    for (const line of logged) {
      expect(line).not.toMatch(
        /duplicate key|customers_org_id_email_key|secret-row-value/i,
      );
    }
  });
});
