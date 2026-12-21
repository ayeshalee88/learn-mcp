import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import {
  answerQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  getSalesSummary,
  listOrders,
  QUESTION_NAMES,
  type QuestionInput,
} from "../src/sales";

/**
 * The data matrix (book lesson 19.12).
 *
 * Two companies exist in the test branch: `stockroom-demo`, loaded by the
 * migrations, and a small company created here. Every test acts as the small
 * company and tries to reach the demo company through each business table and
 * each sales tool. It checks both sides of the boundary: the matrix company
 * must see its own rows (so a query that fails closed and returns nothing is
 * caught too), and it must never see a demo row, order, customer or product.
 *
 * The table probes run inside savepoints and always roll back, so even a
 * planted policy bug cannot leave a stray row behind for another test.
 */

const connectionString = env.HYPERDRIVE.connectionString;
const databaseConfigured =
  typeof connectionString === "string" &&
  connectionString.startsWith("postgres") &&
  !connectionString.includes("replace-me") &&
  !connectionString.includes("ep-xxx");

const DEMO_ORG = "stockroom-demo";
const MATRIX_ORG = "test-matrix-company";

const DEMO_CUSTOMER_EMAIL = "ops@acmehardware.example";
const DEMO_PRODUCT_NAME = "Wireless Mouse";
const DEMO_ORDER_ID = "SO-2026-0001";

const MATRIX_EMAIL = "matrix@attacker.example";
const MATRIX_PRODUCT = "Matrix Widget";
const MATRIX_CATEGORY = "Matrix Category";
const MATRIX_CITY = "Matrixville";
const MATRIX_ORDER_ID = "SO-2099-000001";

let demoMarkers: string[] = [];

async function seedMatrixCompany(): Promise<void> {
  await forTenant(MATRIX_ORG, async (client) => {
    await client.query(
      "delete from sales.order_items where org_id = $1",
      [MATRIX_ORG],
    );
    await client.query("delete from sales.orders where org_id = $1", [
      MATRIX_ORG,
    ]);
    await client.query("delete from sales.products where org_id = $1", [
      MATRIX_ORG,
    ]);
    await client.query("delete from sales.categories where org_id = $1", [
      MATRIX_ORG,
    ]);
    await client.query("delete from sales.customers where org_id = $1", [
      MATRIX_ORG,
    ]);

    await client.query(
      `insert into sales.customers (org_id, customer_id, name, email, city)
       values ($1, 1, $2, $3, $4)`,
      [MATRIX_ORG, "Matrix Attacker", MATRIX_EMAIL, MATRIX_CITY],
    );
    await client.query(
      `insert into sales.categories (org_id, category_id, name)
       values ($1, 1, $2)`,
      [MATRIX_ORG, MATRIX_CATEGORY],
    );
    await client.query(
      `insert into sales.products
         (org_id, product_id, category_id, name, list_price)
       values ($1, 1, 1, $2, $3)`,
      [MATRIX_ORG, MATRIX_PRODUCT, "12.50"],
    );
    await client.query(
      `insert into sales.orders (org_id, order_id, customer_id, order_date)
       values ($1, $2, 1, $3::date)`,
      [MATRIX_ORG, MATRIX_ORDER_ID, "2099-01-15"],
    );
    await client.query(
      `insert into sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ($1, $2, 1, 1, 2, $3)`,
      [MATRIX_ORG, MATRIX_ORDER_ID, "12.50"],
    );
  });
}

async function collectDemoMarkers(): Promise<string[]> {
  const demo = await forTenant(DEMO_ORG, async (client) => {
    const result = await client.query<{
      emails: string[];
      customer_names: string[];
      cities: string[];
      product_names: string[];
      category_names: string[];
      order_ids: string[];
    }>(
      `select
         array(select email from sales.customers) as emails,
         array(select name from sales.customers) as customer_names,
         array(select city from sales.customers) as cities,
         array(select name from sales.products) as product_names,
         array(select name from sales.categories) as category_names,
         array(select order_id from sales.orders) as order_ids`,
    );
    return result.rows[0];
  });

  return [
    ...new Set([
      ...demo.emails,
      ...demo.customer_names,
      ...demo.cities,
      ...demo.product_names,
      ...demo.category_names,
      ...demo.order_ids,
    ]),
  ];
}

function expectNoDemoMarkers(value: unknown, label: string): void {
  const text = JSON.stringify(value);
  for (const marker of demoMarkers) {
    expect(text, `${label} leaked "${marker}"`).not.toContain(marker);
  }
}

type ReadProbe = {
  table: string;
  sql: string;
  params: unknown[];
};

const VICTIM_READ_PROBES: ReadProbe[] = [
  {
    table: "sales.customers",
    sql: "select * from sales.customers where email = $1",
    params: [DEMO_CUSTOMER_EMAIL],
  },
  {
    table: "sales.categories",
    sql: "select * from sales.categories where name = $1",
    params: ["Furniture"],
  },
  {
    table: "sales.products",
    sql: "select * from sales.products where name = $1",
    params: [DEMO_PRODUCT_NAME],
  },
  {
    table: "sales.orders",
    sql: "select * from sales.orders where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    table: "sales.order_items",
    sql: "select * from sales.order_items where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    table: "staging.flat_sales",
    sql: "select * from staging.flat_sales where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
];

type WriteProbe = {
  name: string;
  sql: string;
  params: unknown[];
};

type ProbeOutcome =
  | { name: string; ok: true; rowCount: number | null }
  | { name: string; ok: false; message: string };

async function runProbes(probes: WriteProbe[]): Promise<ProbeOutcome[]> {
  return forTenant(MATRIX_ORG, async (client) => {
    const outcomes: ProbeOutcome[] = [];

    for (const [index, probe] of probes.entries()) {
      const savepoint = `probe_${index}`;
      await client.query(`savepoint ${savepoint}`);
      try {
        const result = await client.query(probe.sql, probe.params);
        outcomes.push({
          name: probe.name,
          ok: true,
          rowCount: result.rowCount,
        });
      } catch (error) {
        outcomes.push({
          name: probe.name,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        // Always undo the attempt, so a bug that lets a write through cannot
        // pollute the demo company for another test.
        await client.query(`rollback to savepoint ${savepoint}`);
      }
    }

    return outcomes;
  });
}

const VICTIM_UPDATE_DELETE_PROBES: WriteProbe[] = [
  {
    name: "update sales.customers",
    sql: "update sales.customers set city = city where email = $1",
    params: [DEMO_CUSTOMER_EMAIL],
  },
  {
    name: "delete sales.customers",
    sql: "delete from sales.customers where email = $1",
    params: [DEMO_CUSTOMER_EMAIL],
  },
  {
    name: "update sales.categories",
    sql: "update sales.categories set name = name where name = $1",
    params: ["Furniture"],
  },
  {
    name: "delete sales.categories",
    sql: "delete from sales.categories where name = $1",
    params: ["Furniture"],
  },
  {
    name: "update sales.products",
    sql: "update sales.products set list_price = list_price where name = $1",
    params: [DEMO_PRODUCT_NAME],
  },
  {
    name: "delete sales.products",
    sql: "delete from sales.products where name = $1",
    params: [DEMO_PRODUCT_NAME],
  },
  {
    name: "update sales.orders",
    sql: "update sales.orders set order_date = order_date where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    name: "delete sales.orders",
    sql: "delete from sales.orders where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    name: "update sales.order_items",
    sql: "update sales.order_items set quantity = quantity where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    name: "delete sales.order_items",
    sql: "delete from sales.order_items where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
];

const VICTIM_INSERT_PROBES: WriteProbe[] = [
  {
    name: "insert sales.customers for demo",
    sql: `insert into sales.customers (org_id, customer_id, name, email, city)
          values ($1, 999999, 'Matrix Probe', 'matrix-probe@example.com', 'Nowhere')`,
    params: [DEMO_ORG],
  },
  {
    name: "insert sales.categories for demo",
    sql: `insert into sales.categories (org_id, category_id, name)
          values ($1, 999999, 'Matrix Probe Category')`,
    params: [DEMO_ORG],
  },
  {
    name: "insert sales.products for demo",
    sql: `insert into sales.products
            (org_id, product_id, category_id, name, list_price)
          values ($1, 999999, 1, 'Matrix Probe Product', 1.00)`,
    params: [DEMO_ORG],
  },
  {
    name: "insert sales.orders for demo",
    sql: `insert into sales.orders (org_id, order_id, customer_id, order_date)
          values ($1, 'SO-2099-MATRIXPROBE', 1, '2099-01-01'::date)`,
    params: [DEMO_ORG],
  },
  {
    name: "insert sales.order_items for demo",
    sql: `insert into sales.order_items
            (org_id, order_id, line_no, product_id, quantity, unit_price)
          values ($1, $2, 99, 1, 1, 1.00)`,
    params: [DEMO_ORG, DEMO_ORDER_ID],
  },
];

const STAGING_WRITE_PROBES: WriteProbe[] = [
  {
    name: "update staging.flat_sales",
    sql: "update staging.flat_sales set customer_city = customer_city where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    name: "delete staging.flat_sales",
    sql: "delete from staging.flat_sales where order_id = $1",
    params: [DEMO_ORDER_ID],
  },
  {
    name: "insert staging.flat_sales",
    sql: `insert into staging.flat_sales
            (order_id, order_date, customer_name, customer_email, customer_city,
             product_name, category, unit_price, quantity)
          values ($1, '2099-01-01', 'Probe', 'probe@example.com', 'Nowhere',
                  'Probe', 'Probe', '1.00', '1')`,
    params: ["SO-2099-MATRIXSTAGING"],
  },
];

function missingCustomerMessage(email: string): string {
  return `No customer with email "${email}" exists in your company. Check the address with list_orders or answer_business_question (question "best_customers"), then call create_order again.`;
}

function missingProductMessage(productName: string): string {
  return `No product named "${productName}" exists in your company. Check the exact names with get_sales_summary (groupBy "product") or answer_business_question (question "top_products"), then call create_order again.`;
}

describe.skipIf(!databaseConfigured)("the data matrix", () => {
  beforeAll(async () => {
    await seedMatrixCompany();
    demoMarkers = await collectDemoMarkers();
  }, 90_000);

  it(
    "shows the matrix company only its own rows in every business table",
    async () => {
      const result = await forTenant(MATRIX_ORG, async (client) => {
        const counts = await client.query<{
          customers: number;
          categories: number;
          products: number;
          orders: number;
          order_items: number;
          flat_sales: number;
        }>(
          `select
             (select count(*)::int from sales.customers) as customers,
             (select count(*)::int from sales.categories) as categories,
             (select count(*)::int from sales.products) as products,
             (select count(*)::int from sales.orders) as orders,
             (select count(*)::int from sales.order_items) as order_items,
             (select count(*)::int from staging.flat_sales) as flat_sales`,
        );

        const victimRows: Array<{ table: string; rows: number }> = [];
        for (const probe of VICTIM_READ_PROBES) {
          const rows = await client.query(probe.sql, probe.params);
          victimRows.push({ table: probe.table, rows: rows.rows.length });
        }

        return { counts: counts.rows[0], victimRows };
      });

      expect(result.counts).toEqual({
        customers: 1,
        categories: 1,
        products: 1,
        orders: 1,
        order_items: 1,
        flat_sales: 0,
      });
      for (const probe of result.victimRows) {
        expect(probe.rows, probe.table).toBe(0);
      }
    },
    120_000,
  );

  it(
    "cannot change another company's rows or write rows for its org_id",
    async () => {
      const changes = await runProbes(VICTIM_UPDATE_DELETE_PROBES);
      for (const outcome of changes) {
        expect(outcome.ok, outcome.name).toBe(true);
        if (outcome.ok) {
          expect(outcome.rowCount, outcome.name).toBe(0);
        }
      }

      const inserts = await runProbes(VICTIM_INSERT_PROBES);
      for (const outcome of inserts) {
        expect(outcome.ok, outcome.name).toBe(false);
        if (!outcome.ok) {
          expect(outcome.message, outcome.name).toMatch(/row-level security/i);
        }
      }

      const stagingWrites = await runProbes(STAGING_WRITE_PROBES);
      for (const outcome of stagingWrites) {
        expect(outcome.ok, outcome.name).toBe(false);
        if (!outcome.ok) {
          expect(outcome.message, outcome.name).toMatch(/permission denied/i);
        }
      }
    },
    120_000,
  );

  it(
    "returns only the matrix company's rows from every read tool",
    async () => {
      const orders = await listOrders(MATRIX_ORG, { limit: 50 });
      expect(orders.orders).toHaveLength(1);
      expect(orders.orders[0]).toMatchObject({
        orderId: MATRIX_ORDER_ID,
        customerEmail: MATRIX_EMAIL,
        total: 25,
      });
      expectNoDemoMarkers(orders, "list_orders");

      const missingOrderFilter = await listOrders(MATRIX_ORG, {
        customerEmail: DEMO_CUSTOMER_EMAIL,
        limit: 50,
      });
      expect(missingOrderFilter).toEqual({ orders: [], truncated: false });
      expectNoDemoMarkers(missingOrderFilter, "list_orders customer filter");

      const missingProductFilter = await listOrders(MATRIX_ORG, {
        productName: DEMO_PRODUCT_NAME,
        limit: 50,
      });
      expect(missingProductFilter).toEqual({ orders: [], truncated: false });
      expectNoDemoMarkers(missingProductFilter, "list_orders product filter");

      for (const groupBy of ["month", "product", "customer"] as const) {
        const summary = await getSalesSummary(MATRIX_ORG, {
          groupBy,
          limit: 50,
        });
        expect(summary.rows.length, groupBy).toBeGreaterThan(0);
        expectNoDemoMarkers(summary, `get_sales_summary ${groupBy}`);
      }

      for (const question of QUESTION_NAMES) {
        const input: QuestionInput = {
          question,
          limit: 50,
          customerEmail:
            question === "customer_order_history"
              ? DEMO_CUSTOMER_EMAIL
              : undefined,
          productName:
            question === "product_price_history"
              ? DEMO_PRODUCT_NAME
              : undefined,
        };
        const table = await answerQuestion(MATRIX_ORG, input);
        if (
          question === "customer_order_history" ||
          question === "product_price_history"
        ) {
          expect(table.rows, question).toHaveLength(0);
        } else {
          expect(table.rows.length, question).toBeGreaterThan(0);
        }
        expectNoDemoMarkers(table, `answer_business_question ${question}`);
      }

      const ownHistory = await answerQuestion(MATRIX_ORG, {
        question: "customer_order_history",
        limit: 10,
        customerEmail: MATRIX_EMAIL,
      });
      expect(ownHistory.rows).toHaveLength(1);

      const comparison = await compareDesigns(MATRIX_ORG, {
        question: "monthly_revenue",
        limit: 10,
      });
      expect(comparison.normalized.rows).toHaveLength(1);
      expect(comparison.flat.rows).toHaveLength(0);
      expect(comparison.hasSheetRows).toBe(false);
      expectNoDemoMarkers(comparison, "compare_designs");

      const schema = await describeSchema(MATRIX_ORG);
      expect(schema).toHaveLength(6);
      expectNoDemoMarkers(schema, "describe_schema");
    },
    240_000,
  );

  it(
    "answers a missing row and another company's row the same way, and creates orders only for its own company",
    async () => {
      const victimCustomer = await createOrder(MATRIX_ORG, {
        customerEmail: DEMO_CUSTOMER_EMAIL,
        orderDate: "2099-02-01",
        items: [{ productName: MATRIX_PRODUCT, quantity: 1 }],
      });
      expect(victimCustomer).toEqual({
        outcome: "invalid",
        message: missingCustomerMessage(DEMO_CUSTOMER_EMAIL),
      });

      const missingCustomer = await createOrder(MATRIX_ORG, {
        customerEmail: "nobody@matrix.example",
        orderDate: "2099-02-01",
        items: [{ productName: MATRIX_PRODUCT, quantity: 1 }],
      });
      expect(missingCustomer).toEqual({
        outcome: "invalid",
        message: missingCustomerMessage("nobody@matrix.example"),
      });

      const victimProduct = await createOrder(MATRIX_ORG, {
        customerEmail: MATRIX_EMAIL,
        orderDate: "2099-02-01",
        items: [{ productName: DEMO_PRODUCT_NAME, quantity: 1 }],
      });
      expect(victimProduct).toEqual({
        outcome: "invalid",
        message: missingProductMessage(DEMO_PRODUCT_NAME),
      });

      const missingProduct = await createOrder(MATRIX_ORG, {
        customerEmail: MATRIX_EMAIL,
        orderDate: "2099-02-01",
        items: [{ productName: "Matrix Missing Widget", quantity: 1 }],
      });
      expect(missingProduct).toEqual({
        outcome: "invalid",
        message: missingProductMessage("Matrix Missing Widget"),
      });

      const created = await createOrder(MATRIX_ORG, {
        customerEmail: MATRIX_EMAIL,
        orderDate: "2099-02-01",
        items: [{ productName: MATRIX_PRODUCT, quantity: 1 }],
      });
      expect(created.outcome).toBe("created");
      if (created.outcome !== "created") {
        throw new Error(created.message);
      }

      try {
        expect(created.order.customerEmail).toBe(MATRIX_EMAIL);
        expect(created.order.total).toBe(12.5);
        expectNoDemoMarkers(created.order, "create_order");
      } finally {
        await forTenant(MATRIX_ORG, async (client) => {
          await client.query(
            `delete from sales.order_items
              where org_id = $1 and order_id = $2`,
            [MATRIX_ORG, created.order.orderId],
          );
          await client.query(
            "delete from sales.orders where org_id = $1 and order_id = $2",
            [MATRIX_ORG, created.order.orderId],
          );
        });
      }
    },
    120_000,
  );
});
