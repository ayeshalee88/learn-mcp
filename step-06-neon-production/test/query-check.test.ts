import { describe, expect, it } from "vitest";
import salesSource from "../src/sales.ts?raw";

/**
 * The query check that the data matrix cannot replace.
 *
 * Row-level security hides another company's rows even when a query forgets
 * its `org_id` filter, so a matrix acting as one company would still pass.
 * This test reads every SQL template in `src/sales.ts` that touches a business
 * table and requires it to filter by the company parameter (`org_id = $1`) or,
 * for an insert, to write `org_id` explicitly. A query that loses its filter
 * fails here even though RLS would keep the data apart at run time.
 *
 * The scanner is deliberately small: the queries are template literals in one
 * reviewed file, and a test that reads them directly needs no database.
 */

const BUSINESS_TABLE_REFERENCE =
  /\b(?:from|join|into|update|delete\s+from)\s+(?:sales|staging)\.[a-z_]+/i;

/** Returns the body of every template literal in a TypeScript source string. */
function templateLiterals(source: string): string[] {
  const literals: string[] = [];
  let index = 0;

  while (index < source.length) {
    if (source[index] !== "`") {
      index += 1;
      continue;
    }

    index += 1;
    let body = "";
    let interpolationDepth = 0;

    while (index < source.length) {
      const char = source[index];

      if (char === "\\") {
        body += char;
        index += 1;
        if (index < source.length) {
          body += source[index];
          index += 1;
        }
        continue;
      }

      if (char === "`" && interpolationDepth === 0) {
        index += 1;
        break;
      }

      if (char === "$" && source[index + 1] === "{") {
        interpolationDepth += 1;
        body += "${";
        index += 2;
        continue;
      }

      if (interpolationDepth > 0) {
        if (char === "{") interpolationDepth += 1;
        if (char === "}") interpolationDepth -= 1;
      }

      body += char;
      index += 1;
    }

    literals.push(body);
  }

  return literals;
}

/** Lists every business query in a source string that misses its company scope. */
function violationsIn(source: string): string[] {
  const violations: string[] = [];

  for (const literal of templateLiterals(source)) {
    if (!BUSINESS_TABLE_REFERENCE.test(literal)) continue;

    const compact = literal.replace(/\s+/g, " ").trim();
    const insert = compact.match(
      /insert\s+into\s+(sales\.[a-z_]+|staging\.[a-z_]+)\s*\(([^)]*)\)/i,
    );

    if (insert !== null) {
      const table = insert[1].toLowerCase();
      const columns = insert[2].toLowerCase();
      if (table.startsWith("sales.")) {
        if (!/\borg_id\b/.test(columns)) {
          violations.push(`insert into ${table} must write org_id: ${compact}`);
        }
      } else if (!/\border_id\b/.test(columns)) {
        // staging.flat_sales has no org_id; its policy scopes rows by order.
        violations.push(
          `insert into ${table} must write order_id: ${compact}`,
        );
      }
      continue;
    }

    if (!/\borg_id\s*=\s*\$1\b/i.test(compact)) {
      violations.push(
        `business query must filter by org_id = $1: ${compact}`,
      );
    }
  }

  return violations;
}

describe("every business query keeps its company filter", () => {
  it("finds business queries to check", () => {
    const businessQueries = templateLiterals(salesSource).filter((literal) =>
      BUSINESS_TABLE_REFERENCE.test(literal),
    );
    expect(businessQueries.length).toBeGreaterThanOrEqual(10);
  });

  it("fails a query that has no org_id filter", () => {
    const planted = [
      "const bad = `",
      "  select * from sales.orders where customer_id = $1",
      "`;",
    ].join("\n");

    expect(violationsIn(planted)).toEqual([
      expect.stringContaining("org_id = $1"),
    ]);
  });

  it("accepts an insert that writes org_id", () => {
    const good = [
      "const ok = `",
      "  insert into sales.orders (org_id, order_id) values ($1, $2)",
      "`;",
    ].join("\n");

    expect(violationsIn(good)).toEqual([]);
  });

  it("passes for the server's queries", () => {
    expect(violationsIn(salesSource)).toEqual([]);
  });
});
