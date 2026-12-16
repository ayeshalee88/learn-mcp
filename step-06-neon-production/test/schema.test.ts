import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { forTenant, withDatabase } from "../src/db";

/**
 * Proof that the migrations ended where the walkthrough says they did.
 *
 * `test/global-setup.ts` drops the schemas and applies every migration again,
 * so these counts describe the files, not a copy of the database that may have
 * drifted. They only run when the Hyperdrive local connection string is set to
 * a real connector-role URL.
 */

const connectionString = env.HYPERDRIVE.connectionString;
const databaseConfigured =
  typeof connectionString === "string" &&
  connectionString.startsWith("postgres") &&
  !connectionString.includes("replace-me") &&
  !connectionString.includes("ep-xxx");

describe.skipIf(!databaseConfigured)("the normalized sample data", () => {
  it("loads one year of sales under the demo company", async () => {
    const counts = await forTenant("stockroom-demo", async (client) => {
      const result = await client.query<{
        customers: number;
        categories: number;
        products: number;
        orders: number;
        order_items: number;
      }>(
        `select
           (select count(*)::int from sales.customers where org_id = $1) as customers,
           (select count(*)::int from sales.categories where org_id = $1) as categories,
           (select count(*)::int from sales.products where org_id = $1) as products,
           (select count(*)::int from sales.orders where org_id = $1) as orders,
           (select count(*)::int from sales.order_items where org_id = $1) as order_items`,
        ["stockroom-demo"],
      );
      return result.rows[0];
    });

    expect(counts).toEqual({
      customers: 10,
      categories: 5,
      products: 13,
      orders: 64,
      order_items: 118,
    });
  });

  it("makes every foreign key between business tables include org_id", async () => {
    const definitions = await withDatabase(async (client) => {
      const result = await client.query<{ definition: string }>(
        `select pg_get_constraintdef(oid) as definition
           from pg_constraint
          where connamespace = 'sales'::regnamespace
            and contype = 'f'`,
      );
      return result.rows.map((row) => row.definition);
    });

    expect(definitions).toHaveLength(4);
    for (const definition of definitions) {
      expect(definition).toContain("FOREIGN KEY (org_id");
    }
  });

  it("keeps the price charged at sale time, whatever the catalogue says now", async () => {
    const rows = await forTenant("stockroom-demo", async (client) => {
      const result = await client.query<{
        list_price: string;
        unit_price: string;
      }>(
        `select products.list_price, order_items.unit_price
           from sales.order_items
           join sales.products using (org_id, product_id)
          where order_items.org_id = $1
            and order_items.order_id = $2`,
        ["stockroom-demo", "SO-2026-0039"],
      );
      return result.rows;
    });

    expect(rows).toEqual([{ list_price: "24.99", unit_price: "29.99" }]);
  });
});
