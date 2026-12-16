import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  answerQuestion,
  compareDesigns,
  describeSchema,
  QUESTION_NAMES,
  validateQuestionInput,
  type QuestionInput,
} from "../src/sales";

/**
 * The three read-only tools, run against the migrated test branch.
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

describe.skipIf(!databaseConfigured)("the read-only sales tools", () => {
  it("offers exactly ten fixed questions", () => {
    expect(QUESTION_NAMES).toHaveLength(10);
  });

  it("describes the live catalog, not a copy of it", async () => {
    const tables = await describeSchema();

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
