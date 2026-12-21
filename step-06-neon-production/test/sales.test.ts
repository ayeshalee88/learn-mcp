import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import {
  answerQuestion,
  compareDesigns,
  createOrder,
  decodeOrderCursor,
  describeSchema,
  getSalesSummary,
  listOrders,
  QUESTION_NAMES,
  SUMMARY_GROUPS,
  validateQuestionInput,
  type QuestionInput,
} from "../src/sales";

/**
 * The sales tools, run against the migrated test branch.
 *
 * The migrations load the year of sales under `stockroom-demo`, so every
 * answer here is about that company. A question that needs a customer or a
 * product gets the demo's Acme and Wireless Mouse rows, because those are the
 * two the flat sheet planted inconsistencies for.
 */

const connectionString = env.HYPERDRIVE.connectionString;
const databaseConfigured =
  typeof connectionString === "string" &&
  connectionString.startsWith("postgres") &&
  !connectionString.includes("replace-me") &&
  !connectionString.includes("ep-xxx");

const DEMO_ORG = "stockroom-demo";
const CREATE_ORG = "test-create-order";

/**
 * A tiny company of its own, so a write test never changes the demo totals the
 * read tests assert and never races another test file.
 */
async function countCreateOrderRows(): Promise<{
  orders: number;
  items: number;
}> {
  return forTenant(CREATE_ORG, async (client) => {
    const result = await client.query<{ orders: number; items: number }>(
      `select
         (select count(*)::int from sales.orders where org_id = $1) as orders,
         (select count(*)::int from sales.order_items where org_id = $1) as items`,
      [CREATE_ORG],
    );
    return result.rows[0];
  });
}

async function seedCreateOrderCompany(): Promise<void> {
  await forTenant(CREATE_ORG, async (client) => {
    await client.query(
      `insert into sales.customers (org_id, customer_id, name, email, city)
       values ($1, 1, $2, $3, $4)`,
      [CREATE_ORG, "Create Order Customer", "create-order@example.com", "Lahore"],
    );
    await client.query(
      `insert into sales.categories (org_id, category_id, name)
       values ($1, 1, $2)`,
      [CREATE_ORG, "Test Category"],
    );
    await client.query(
      `insert into sales.products
         (org_id, product_id, category_id, name, list_price)
       values ($1, 1, 1, $2, $3), ($1, 2, 1, $4, $5)`,
      [CREATE_ORG, "Test Widget", "24.99", "Test Gadget", "10.50"],
    );
  });
}

/** One input per question, with the two required names filled in. */
const INPUTS: Array<{ question: QuestionInput["question"]; input: QuestionInput }> =
  QUESTION_NAMES.map((question) => {
    const input: QuestionInput = {
      question,
      limit: 10,
      customerEmail: "ops@acmehardware.example",
      productName: "Wireless Mouse",
    };
    return { question, input };
  });

describe.skipIf(!databaseConfigured)("the sales tools", () => {
  beforeAll(async () => {
    await seedCreateOrderCompany();
  }, 90_000);

  it("offers exactly ten fixed questions", () => {
    expect(QUESTION_NAMES).toHaveLength(10);
  });

  it("describes the live catalog, not a copy of it", async () => {
    const tables = await describeSchema(DEMO_ORG);

    expect(tables.map((table) => `${table.schema}.${table.table}`)).toEqual([
      "sales.customers",
      "sales.categories",
      "sales.products",
      "sales.orders",
      "sales.order_items",
      "staging.flat_sales",
    ]);

    const items = tables.find((table) => table.table === "order_items");
    expect(items?.columns.map((column) => column.name)).toEqual([
      "org_id",
      "order_id",
      "line_no",
      "product_id",
      "quantity",
      "unit_price",
    ]);

    for (const table of tables) {
      if (table.schema !== "sales") continue;
      expect(table.constraints.some((rule) => rule.startsWith("PRIMARY KEY (org_id"))).toBe(true);
    }

    const foreignKeys = tables
      .flatMap((table) => table.constraints)
      .filter((rule) => rule.startsWith("FOREIGN KEY"));
    expect(foreignKeys).toHaveLength(4);
    for (const definition of foreignKeys) {
      expect(definition).toContain("FOREIGN KEY (org_id");
    }
  });

  // Each question opens its own connection through the local Hyperdrive
  // binding. Ten sequential connections can exceed Vitest's default timeout
  // when the developer's link to Neon is slow.
  it(
    "answers every question without accepting SQL",
    async () => {
      for (const { question, input } of INPUTS) {
        const table = await answerQuestion(DEMO_ORG, input);
        expect(table.columns.length, question).toBeGreaterThan(0);
        // Every question returns rows for the demo company except the one
        // filtered to a customer or product, which has matches too; a zero here
        // would mean the query ran but found nothing.
        expect(table.rows.length, question).toBeGreaterThan(0);
      }
    },
    90_000,
  );

  it("totals the year and lists it by month", async () => {
    const table = await answerQuestion(DEMO_ORG, {
      question: "monthly_revenue",
      limit: 10,
    });

    expect(table.rows).toHaveLength(12);
    const total = table.rows.reduce(
      (sum, row) => sum + Number(row.revenue),
      0,
    );
    expect(total).toBeCloseTo(34175.95, 2);
  });

  it("caps a listing question at the limit and says so", async () => {
    const three = await answerQuestion(DEMO_ORG, {
      question: "top_products",
      limit: 3,
    });
    expect(three.rows).toHaveLength(3);
    expect(three.truncated).toBe(true);

    const all = await answerQuestion(DEMO_ORG, {
      question: "top_products",
      limit: 50,
    });
    expect(all.rows).toHaveLength(13);
    expect(all.truncated).toBe(false);
  });

  it("keeps the sale-time price next to today's catalogue price", async () => {
    const table = await answerQuestion(DEMO_ORG, {
      question: "product_price_history",
      limit: 50,
      productName: "Wireless Mouse",
    });

    const prices = table.rows.map((row) => Number(row.unit_price));
    expect(prices.filter((price) => price === 24.99)).toHaveLength(10);
    expect(prices.filter((price) => price === 29.99)).toHaveLength(1);
  });

  it("returns one customer's orders, newest last", async () => {
    const table = await answerQuestion(DEMO_ORG, {
      question: "customer_order_history",
      limit: 50,
      customerEmail: "OPS@acmehardware.example",
    });

    expect(table.rows.length).toBeGreaterThan(1);
    const dates = table.rows.map((row) => String(row.order_date));
    expect([...dates].sort()).toEqual(dates);
  });

  it("rejects an orders cursor it did not issue", () => {
    expect(decodeOrderCursor("not-a-cursor")).toBeNull();
    expect(decodeOrderCursor("orders.v1.bm90")).toBeNull();
    expect(decodeOrderCursor("orders.v1.")).toBeNull();
  });

  it(
    "pages through orders newest first without repeating one",
    async () => {
      const first = await listOrders(DEMO_ORG, { limit: 5 });
      expect(first.orders).toHaveLength(5);
      expect(first.truncated).toBe(true);
      expect(first.nextCursor).toBeDefined();
      expect(decodeOrderCursor(first.nextCursor ?? "")).not.toBeNull();

      expect(first.orders[0]).toMatchObject({
        orderId: "SO-2026-0064",
        orderDate: "2026-12-09",
        customerName: "Harbor Point",
        customerEmail: "buying@harborpoint.example",
        lines: 2,
        units: 7,
        total: 291.5,
      });

      const second = await listOrders(DEMO_ORG, {
        limit: 5,
        cursor: first.nextCursor,
      });
      expect(second.orders).toHaveLength(5);
      expect(second.truncated).toBe(true);

      const firstIds = new Set(first.orders.map((order) => order.orderId));
      for (const order of second.orders) {
        expect(firstIds.has(order.orderId)).toBe(false);
      }

      const keys = [...first.orders, ...second.orders].map(
        (order) => `${order.orderDate}|${order.orderId}`,
      );
      expect([...keys].sort().reverse()).toEqual(keys);
    },
    90_000,
  );

  it(
    "filters orders by date range, customer and product",
    async () => {
      const january = await listOrders(DEMO_ORG, {
        from: "2026-01-01",
        to: "2026-01-31",
        limit: 50,
      });
      expect(january.orders).toHaveLength(6);
      expect(
        january.orders.every((order) => order.orderDate.startsWith("2026-01")),
      ).toBe(true);
      expect(january.truncated).toBe(false);
      expect(january.nextCursor).toBeUndefined();

      const acme = await listOrders(DEMO_ORG, {
        customerEmail: "OPS@acmehardware.example",
        limit: 50,
      });
      expect(acme.orders.length).toBeGreaterThan(1);
      expect(
        acme.orders.every(
          (order) =>
            order.customerEmail.toLowerCase() === "ops@acmehardware.example",
        ),
      ).toBe(true);

      const mouseOrders = await listOrders(DEMO_ORG, {
        productName: "wireless mouse",
        limit: 50,
      });
      const mouseIds = mouseOrders.orders.map((order) => order.orderId);
      expect(mouseIds).toContain("SO-2026-0007");
      expect(mouseIds).not.toContain("SO-2026-0002");

      // The filter picks orders containing the product; its totals still cover
      // every line on the order, not just the matching product.
      const mixed = mouseOrders.orders.find(
        (order) => order.orderId === "SO-2026-0020",
      );
      expect(mixed).toMatchObject({ lines: 2, units: 6, total: 341.97 });
    },
    90_000,
  );

  it(
    "summarizes sales by month, product and customer",
    async () => {
      expect(SUMMARY_GROUPS).toEqual(["month", "product", "customer"]);

      const byMonth = await getSalesSummary(DEMO_ORG, {
        groupBy: "month",
        limit: 5,
      });
      expect(byMonth.columns).toEqual(["month", "orders", "revenue"]);
      expect(byMonth.rows).toHaveLength(12);
      expect(byMonth.truncated).toBe(false);
      const total = byMonth.rows.reduce(
        (sum, row) => sum + Number(row.revenue),
        0,
      );
      expect(total).toBeCloseTo(34175.95, 2);

      const byProduct = await getSalesSummary(DEMO_ORG, {
        groupBy: "product",
        limit: 3,
      });
      expect(byProduct.columns).toEqual([
        "product",
        "category",
        "units",
        "revenue",
      ]);
      expect(byProduct.rows).toHaveLength(3);
      expect(byProduct.truncated).toBe(true);

      const byCustomer = await getSalesSummary(DEMO_ORG, {
        groupBy: "customer",
        limit: 3,
      });
      expect(byCustomer.columns).toEqual([
        "customer_email",
        "city",
        "orders",
        "revenue",
      ]);
      expect(byCustomer.rows).toHaveLength(3);
      expect(byCustomer.truncated).toBe(true);
    },
    90_000,
  );

  it(
    "rejects an invalid order and writes nothing",
    async () => {
      const before = await countCreateOrderRows();

      const missingCustomer = await createOrder(CREATE_ORG, {
        customerEmail: "nobody@example.com",
        orderDate: "2026-12-21",
        items: [{ productName: "Test Widget", quantity: 1 }],
      });
      expect(missingCustomer.outcome).toBe("invalid");
      if (missingCustomer.outcome === "invalid") {
        expect(missingCustomer.message).toContain("No customer with email");
      }

      const missingProduct = await createOrder(CREATE_ORG, {
        customerEmail: "create-order@example.com",
        orderDate: "2026-12-21",
        items: [{ productName: "Missing Widget", quantity: 1 }],
      });
      expect(missingProduct.outcome).toBe("invalid");
      if (missingProduct.outcome === "invalid") {
        expect(missingProduct.message).toContain('"Missing Widget"');
      }

      const duplicate = await createOrder(CREATE_ORG, {
        customerEmail: "create-order@example.com",
        orderDate: "2026-12-21",
        items: [
          { productName: "Test Widget", quantity: 1 },
          { productName: "test widget", quantity: 2 },
        ],
      });
      expect(duplicate.outcome).toBe("invalid");
      if (duplicate.outcome === "invalid") {
        expect(duplicate.message).toContain("more than once");
      }

      const badQuantity = await createOrder(CREATE_ORG, {
        customerEmail: "create-order@example.com",
        orderDate: "2026-12-21",
        items: [{ productName: "Test Widget", quantity: 0 }],
      });
      expect(badQuantity.outcome).toBe("invalid");
      if (badQuantity.outcome === "invalid") {
        expect(badQuantity.message).toContain("quantity");
      }

      const badDate = await createOrder(CREATE_ORG, {
        customerEmail: "create-order@example.com",
        orderDate: "2026-02-30",
        items: [{ productName: "Test Widget", quantity: 1 }],
      });
      expect(badDate.outcome).toBe("invalid");
      if (badDate.outcome === "invalid") {
        expect(badDate.message).toContain("orderDate");
      }

      expect(await countCreateOrderRows()).toEqual(before);
    },
    90_000,
  );

  it(
    "rejects an order when its second product is missing, writing no order or items",
    async () => {
      const before = await countCreateOrderRows();

      const result = await createOrder(CREATE_ORG, {
        customerEmail: "create-order@example.com",
        orderDate: "2026-12-21",
        items: [
          { productName: "Test Widget", quantity: 1 },
          { productName: "Missing Widget", quantity: 2 },
        ],
      });

      expect(result.outcome).toBe("invalid");
      if (result.outcome === "invalid") {
        expect(result.message).toContain('"Missing Widget"');
      }

      expect(await countCreateOrderRows()).toEqual(before);
    },
    90_000,
  );

  it(
    "creates the order and its lines in one transaction, copying the current price",
    async () => {
      const result = await createOrder(CREATE_ORG, {
        customerEmail: "CREATE-ORDER@example.com",
        orderDate: "2026-12-21",
        items: [
          { productName: "test widget", quantity: 2 },
          { productName: "Test Gadget", quantity: 1 },
        ],
      });

      expect(result.outcome).toBe("created");
      if (result.outcome !== "created") {
        throw new Error(result.message);
      }

      const order = result.order;
      expect(order.orderId).toMatch(/^SO-2026-[0-9a-f]{12}$/);
      expect(order.orderDate).toBe("2026-12-21");
      expect(order.customerName).toBe("Create Order Customer");
      expect(order.customerEmail).toBe("create-order@example.com");
      expect(order.lines).toBe(2);
      expect(order.units).toBe(3);
      expect(order.total).toBeCloseTo(60.48, 2);
      expect(order.items).toEqual([
        {
          lineNo: 1,
          productName: "Test Widget",
          quantity: 2,
          unitPrice: 24.99,
          lineTotal: 49.98,
        },
        {
          lineNo: 2,
          productName: "Test Gadget",
          quantity: 1,
          unitPrice: 10.5,
          lineTotal: 10.5,
        },
      ]);

      // Changing the catalogue afterwards must not rewrite the price charged.
      await forTenant(CREATE_ORG, async (client) => {
        await client.query(
          `update sales.products
              set list_price = 99.99
            where org_id = $1 and product_id = 1`,
          [CREATE_ORG],
        );
      });

      const stored = await forTenant(CREATE_ORG, async (client) => {
        const rows = await client.query<{
          line_no: number;
          order_date: string;
          unit_price: string;
        }>(
          `select items.line_no,
                  items.unit_price::text as unit_price,
                  orders.order_date::text as order_date
             from sales.order_items items
             join sales.orders orders
               on orders.org_id = items.org_id
              and orders.order_id = items.order_id
            where items.org_id = $1
              and items.order_id = $2
            order by items.line_no`,
          [CREATE_ORG, order.orderId],
        );
        return rows.rows;
      });

      expect(stored).toEqual([
        { line_no: 1, order_date: "2026-12-21", unit_price: "24.99" },
        { line_no: 2, order_date: "2026-12-21", unit_price: "10.50" },
      ]);
    },
    90_000,
  );

  it("names the missing parameter instead of running a half query", () => {
    expect(
      validateQuestionInput({ question: "customer_order_history", limit: 10 }),
    ).toContain("customerEmail");
    expect(
      validateQuestionInput({ question: "product_price_history", limit: 10 }),
    ).toContain("productName");
    expect(validateQuestionInput({ question: "monthly_revenue", limit: 10 })).toBeNull();
  });

  it("shows the designs agreeing where the data is clean", async () => {
    const comparison = await compareDesigns(DEMO_ORG, {
      question: "monthly_revenue",
      limit: 10,
    });

    expect(comparison.hasSheetRows).toBe(true);
    expect(comparison.identical).toBe(true);
    expect(comparison.differences).toHaveLength(0);

    const kinds = comparison.anomalies.map((anomaly) => anomaly.kind);
    expect(kinds).toContain("repeated_facts");
    expect(kinds).toContain("multi_value_cell");
    expect(kinds).toContain("customer_with_several_cities");
    expect(kinds).toContain("product_with_several_prices");
    // A plain sum over the sheet cannot run while a cell holds "349.00; 79.00".
    expect(kinds).toContain("query_cannot_run");
  });

  it("shows the designs disagreeing because of a copied fact", async () => {
    const comparison = await compareDesigns(DEMO_ORG, {
      question: "sales_by_city",
      limit: 50,
    });

    expect(comparison.identical).toBe(false);
    expect(comparison.differences.length).toBeGreaterThan(0);

    // The sheet lists Acme in both Austin and Dallas; the normalized design
    // resolves the customer to one city, so the city totals must differ.
    const flatCities = comparison.flat.rows.map((row) => row.city);
    const normalizedCities = comparison.normalized.rows.map((row) => row.city);
    expect(flatCities).toContain("Dallas");
    expect(normalizedCities).not.toContain("Dallas");
  });

  it("says a company with no orders has nothing to compare", async () => {
    const comparison = await compareDesigns("company-with-no-orders", {
      question: "monthly_revenue",
      limit: 10,
    });

    expect(comparison.hasSheetRows).toBe(false);
    expect(comparison.anomalies.map((anomaly) => anomaly.kind)).toEqual([
      "company_has_no_orders",
    ]);
    expect(comparison.normalized.rows).toHaveLength(0);
  });
});
