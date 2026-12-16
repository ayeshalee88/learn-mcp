import type { Client } from "pg";
import { forTenant, withDatabase } from "./db";

/**
 * The read-only business questions, and the schema they run against.
 *
 * Every SQL statement in this file is written here, reviewed once, and takes
 * only values the caller chose from a fixed list: a company id from the
 * verified token, a limit, a customer email or a product name. The model never
 * supplies SQL, a table name or a column name, so it cannot read another
 * company's rows, drop a table or run an unbounded query.
 *
 * The company id is always `$1` and always comes from `caller.orgId` in
 * `src/index.ts`. A tool cannot name a company.
 */

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "units_by_product",
  "best_customers",
  "revenue_by_category",
  "sales_by_city",
  "average_order_value",
  "largest_orders",
  "customer_order_history",
  "product_price_history",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

export type QuestionInput = {
  question: QuestionName;
  limit: number;
  customerEmail?: string;
  productName?: string;
};

export type ResultTable = {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  truncated: boolean;
};

export type Anomaly = {
  kind: string;
  summary: string;
};

export type Difference = {
  row: number;
  column: string;
  flat: unknown;
  normalized: unknown;
};

export type DesignComparison = {
  question: QuestionName;
  flat: ResultTable;
  normalized: ResultTable;
  identical: boolean;
  differences: Difference[];
  anomalies: Anomaly[];
  hasSheetRows: boolean;
};

export type SchemaColumn = {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
};

export type SchemaTable = {
  schema: string;
  table: string;
  columns: SchemaColumn[];
  constraints: string[];
};

/**
 * The normalized side: one row per order line, with the facts a question
 * needs already joined in. Every join carries `org_id` on both sides, which is
 * the same rule the foreign keys enforce.
 */
const NORMALIZED_LINES = `
  select
    items.order_id,
    orders.order_date,
    customers.email as customer_email,
    customers.city as customer_city,
    products.name as product_name,
    categories.name as category,
    items.quantity,
    items.unit_price
  from sales.order_items items
  join sales.orders orders
    on orders.org_id = items.org_id
   and orders.order_id = items.order_id
  join sales.customers customers
    on customers.org_id = orders.org_id
   and customers.customer_id = orders.customer_id
  join sales.products products
    on products.org_id = items.org_id
   and products.product_id = items.product_id
  join sales.categories categories
    on categories.org_id = products.org_id
   and categories.category_id = products.category_id
  where items.org_id = $1
`;

/**
 * The flat side: the same columns, read from the spreadsheet.
 *
 * `staging.flat_sales` has no company column, so the comparison takes the
 * order ids the caller's company owns and reads only those sheet rows. That is
 * the same set of orders both designs describe.
 *
 * The sheet stores lists in cells, so this source has to split them inside the
 * query. That repair is exactly the cost the normalized design removed: every
 * later question would need the same unnest, and the sheet still cannot say
 * which city is right for a customer.
 */
const FLAT_LINES = `
  select
    flat.order_id,
    flat.order_date,
    flat.customer_email,
    flat.customer_city,
    part.product_name,
    part.category,
    part.quantity::integer as quantity,
    part.unit_price::numeric(10, 2) as unit_price
  from staging.flat_sales flat
  cross join lateral unnest(
    string_to_array(flat.product_name, '; '),
    string_to_array(flat.category, '; '),
    string_to_array(flat.unit_price, '; '),
    string_to_array(flat.quantity, '; ')
  ) with ordinality
    as part(product_name, category, unit_price, quantity, part_no)
  where flat.order_id in (
    select orders.order_id
    from sales.orders orders
    where orders.org_id = $1
  )
`;

type QuestionDefinition = {
  /** What the question answers, shown to the model and the user. */
  description: string;
  /** The aggregate, run over a `lines` CTE that both sources provide. */
  sql: string;
  /** Values after `$1` (the company id). */
  params: (input: QuestionInput) => unknown[];
  /** True when the query takes a limit and its result can be truncated. */
  limited: boolean;
};

const fetchLimit = (input: QuestionInput): number => input.limit + 1;

const QUESTIONS: Record<QuestionName, QuestionDefinition> = {
  monthly_revenue: {
    description: "Revenue and order count for each month of the year.",
    limited: false,
    params: () => [],
    sql: `
      select
        to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
        count(distinct order_id)::int as orders,
        round(sum(quantity * unit_price), 2)::float8 as revenue
      from lines
      group by 1
      order by 1
    `,
  },
  top_products: {
    description: "The products that earned the most, with units sold.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        product_name as product,
        category,
        sum(quantity)::int as units,
        round(sum(quantity * unit_price), 2)::float8 as revenue
      from lines
      group by product_name, category
      order by revenue desc, product
      limit $2
    `,
  },
  units_by_product: {
    description:
      "The products sold in the highest quantities, whatever they cost.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        product_name as product,
        category,
        sum(quantity)::int as units,
        count(distinct order_id)::int as orders
      from lines
      group by product_name, category
      order by units desc, product
      limit $2
    `,
  },
  best_customers: {
    description: "The customers who spent the most, with their order counts.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        customer_email,
        customer_city as city,
        count(distinct order_id)::int as orders,
        round(sum(quantity * unit_price), 2)::float8 as revenue
      from lines
      group by customer_email, customer_city
      order by revenue desc, customer_email
      limit $2
    `,
  },
  revenue_by_category: {
    description: "Revenue and units by product category.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        category,
        sum(quantity)::int as units,
        round(sum(quantity * unit_price), 2)::float8 as revenue
      from lines
      group by category
      order by revenue desc
      limit $2
    `,
  },
  sales_by_city: {
    description: "Revenue and order count by the customer's city.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        customer_city as city,
        count(distinct order_id)::int as orders,
        round(sum(quantity * unit_price), 2)::float8 as revenue
      from lines
      group by customer_city
      order by revenue desc
      limit $2
    `,
  },
  average_order_value: {
    description: "Average order value and order count per month.",
    limited: false,
    params: () => [],
    sql: `
      select
        to_char(date_trunc('month', order_date), 'YYYY-MM') as month,
        count(distinct order_id)::int as orders,
        round(
          sum(quantity * unit_price) / count(distinct order_id),
          2
        )::float8 as average_order_value
      from lines
      group by 1
      order by 1
    `,
  },
  largest_orders: {
    description: "The biggest orders by total value.",
    limited: true,
    params: (input) => [fetchLimit(input)],
    sql: `
      select
        order_id,
        min(order_date)::text as order_date,
        count(*)::int as lines,
        sum(quantity)::int as units,
        round(sum(quantity * unit_price), 2)::float8 as total
      from lines
      group by order_id
      order by total desc, order_id
      limit $2
    `,
  },
  customer_order_history: {
    description:
      "Every order one customer placed, newest last. Needs customerEmail.",
    limited: true,
    params: (input) => [input.customerEmail ?? "", fetchLimit(input)],
    sql: `
      select
        order_id,
        min(order_date)::text as order_date,
        count(*)::int as lines,
        sum(quantity)::int as units,
        round(sum(quantity * unit_price), 2)::float8 as total
      from lines
      where lower(customer_email) = lower($2)
      group by order_id
      order by min(order_date), order_id
      limit $3
    `,
  },
  product_price_history: {
    description:
      "Every price one product sold at, by date, with the quantity. Needs productName.",
    limited: true,
    params: (input) => [input.productName ?? "", fetchLimit(input)],
    sql: `
      select
        order_id,
        order_date::text as order_date,
        customer_email,
        quantity,
        round(unit_price, 2)::float8 as unit_price
      from lines
      where lower(product_name) = lower($2)
      order by order_date, order_id
      limit $3
    `,
  },
};

export function questionDescription(question: QuestionName): string {
  return QUESTIONS[question].description;
}

/**
 * Returns an error message when the question needs a parameter the caller did
 * not pass, or null when the input is usable.
 *
 * The model chooses the question, so a missing parameter is its mistake to fix,
 * and the message says which one and gives an example.
 */
export function validateQuestionInput(input: QuestionInput): string | null {
  if (input.question === "customer_order_history" && !input.customerEmail) {
    return 'customer_order_history needs customerEmail, the address as stored in the customers table (for example "ops@acmehardware.example"). Call answer_business_question again with it.';
  }
  if (input.question === "product_price_history" && !input.productName) {
    return 'product_price_history needs productName, the product\'s exact name (for example "Wireless Mouse"). Call answer_business_question again with it.';
  }
  return null;
}

/**
 * Runs one fixed question over one source, with the caller's company as `$1`.
 */
async function runQuestion(
  client: Client,
  source: string,
  orgId: string,
  input: QuestionInput,
): Promise<ResultTable> {
  const definition = QUESTIONS[input.question];
  const sql = `with lines as (${source}) ${definition.sql}`;
  const result = await client.query<Record<string, unknown>>(sql, [
    orgId,
    ...definition.params(input),
  ]);

  const truncated = definition.limited && result.rows.length > input.limit;

  return {
    columns: result.fields.map((field) => field.name),
    rows: truncated ? result.rows.slice(0, input.limit) : result.rows,
    truncated,
  };
}

/** Answers one question for the caller's company, from the normalized tables. */
export async function answerQuestion(
  orgId: string,
  input: QuestionInput,
): Promise<ResultTable> {
  return forTenant(orgId, (client) =>
    runQuestion(client, NORMALIZED_LINES, orgId, input),
  );
}

/**
 * Runs the same question over the flat sheet and the normalized tables, and
 * lists why they differ.
 *
 * The two sources are read over the same order ids, so a difference is the
 * design's doing, not a different set of rows. The anomalies are the reasons:
 * a cell holding a list, one customer recorded in two cities, one product
 * recorded at two prices, and the customer and product facts repeated on every
 * line.
 */
export async function compareDesigns(
  orgId: string,
  input: QuestionInput,
): Promise<DesignComparison> {
  return forTenant(orgId, async (client) => {
    const normalized = await runQuestion(
      client,
      NORMALIZED_LINES,
      orgId,
      input,
    );
    const flat = await runQuestion(client, FLAT_LINES, orgId, input);
    const { anomalies, hasSheetRows } = await collectAnomalies(client, orgId);
    const differences = diffRows(flat, normalized);

    return {
      question: input.question,
      flat,
      normalized,
      identical: differences.length === 0 && flat.rows.length === normalized.rows.length,
      differences,
      anomalies,
      hasSheetRows,
    };
  });
}

/** Compares two result tables row by row, in column order. */
function diffRows(flat: ResultTable, normalized: ResultTable): Difference[] {
  const differences: Difference[] = [];
  const max = Math.max(flat.rows.length, normalized.rows.length);

  for (let index = 0; index < max && differences.length < 20; index += 1) {
    const flatRow = flat.rows[index];
    const normalizedRow = normalized.rows[index];

    if (flatRow === undefined || normalizedRow === undefined) {
      differences.push({
        row: index + 1,
        column: "(row)",
        flat: flatRow ?? null,
        normalized: normalizedRow ?? null,
      });
      continue;
    }

    for (const column of normalized.columns) {
      const flatValue = flatRow[column] ?? null;
      const normalizedValue = normalizedRow[column] ?? null;
      if (JSON.stringify(flatValue) !== JSON.stringify(normalizedValue)) {
        differences.push({
          row: index + 1,
          column,
          flat: flatValue,
          normalized: normalizedValue,
        });
      }
    }
  }

  return differences;
}

/**
 * The sheet's own problems, measured only on this company's order ids.
 *
 * Each check maps to something the normalized schema makes impossible:
 * a list in a cell (1NF), a customer with two cities (3NF), a product at two
 * prices (the copy kept on purpose), and the same facts repeated per line.
 */
async function collectAnomalies(
  client: Client,
  orgId: string,
): Promise<{ anomalies: Anomaly[]; hasSheetRows: boolean }> {
  const anomalies: Anomaly[] = [];

  const totals = await client.query<{
    lines: number;
    customers: number;
    products: number;
  }>(
    `with lines as (${FLAT_LINES})
     select count(*)::int as lines,
            count(distinct customer_email)::int as customers,
            count(distinct product_name)::int as products
       from lines`,
    [orgId],
  );
  const sheet = totals.rows[0];
  const hasSheetRows = sheet.lines > 0;

  if (!hasSheetRows) {
    anomalies.push({
      kind: "company_has_no_orders",
      summary:
        "Your company has no orders in either design, so there is nothing to compare yet. Once it has data (the seed script copies the demo year into it), this tool will run both queries over the same orders.",
    });
    return { anomalies, hasSheetRows };
  }

  anomalies.push({
    kind: "repeated_facts",
    summary: `${sheet.lines} sheet rows repeat the details of ${sheet.customers} customers and ${sheet.products} products. The normalized design stores each of those once and points to it.`,
  });

  const lists = await client.query<{ rows: number }>(
    `select count(*)::int as rows
       from staging.flat_sales flat
      where flat.order_id in (
              select orders.order_id from sales.orders orders
               where orders.org_id = $1
            )
        and (position('; ' in flat.product_name) > 0
          or position('; ' in flat.category) > 0
          or position('; ' in flat.unit_price) > 0
          or position('; ' in flat.quantity) > 0)`,
    [orgId],
  );
  if (lists.rows[0].rows > 0) {
    anomalies.push({
      kind: "multi_value_cell",
      summary: `${lists.rows[0].rows} sheet rows hold several products in one cell (for example "Standing Desk; Monitor Arm"), so every question has to split the list before it can count or total anything. 1NF made each product its own row.`,
    });
  }

  const cities = await client.query<{
    customer_email: string;
    cities: number;
    city_list: string;
  }>(
    `select customer_email,
            count(distinct customer_city)::int as cities,
            string_agg(distinct customer_city, ', ' order by customer_city) as city_list
       from staging.flat_sales flat
      where flat.order_id in (
              select orders.order_id from sales.orders orders
               where orders.org_id = $1
            )
      group by customer_email
     having count(distinct customer_city) > 1`,
    [orgId],
  );
  for (const row of cities.rows) {
    anomalies.push({
      kind: "customer_with_several_cities",
      summary: `${row.customer_email} appears in ${row.cities} cities in the sheet (${row.city_list}), but customers.city holds one row and one city, so every order now reports the same one.`,
    });
  }

  const prices = await client.query<{
    product_name: string;
    prices: number;
    price_list: string;
  }>(
    `with lines as (${FLAT_LINES})
     select product_name,
            count(distinct unit_price)::int as prices,
            string_agg(distinct unit_price::text, ', ' order by unit_price::text) as price_list
       from lines
      group by product_name
     having count(distinct unit_price) > 1`,
    [orgId],
  );
  for (const row of prices.rows) {
    anomalies.push({
      kind: "product_with_several_prices",
      summary: `${row.product_name} sold at ${row.prices} different prices (${row.price_list}) in the sheet. The catalogue keeps one list price and order_items keeps the price charged on each sale, so history and the catalogue no longer argue.`,
    });
  }

  // A plain sum over the sheet: if any cell holds a list, Postgres stops with
  // 22P02 because the text is not one number. That failure is the design's,
  // not the query's, so it belongs in the report.
  try {
    await client.query(
      `select sum(flat.unit_price::numeric * flat.quantity::integer)
         from staging.flat_sales flat
        where flat.order_id in (
                select orders.order_id from sales.orders orders
                 where orders.org_id = $1
              )`,
      [orgId],
    );
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : "unknown";
    anomalies.push({
      kind: "query_cannot_run",
      summary: `A plain revenue total over the sheet fails (Postgres error ${code}): a cell holds text such as "349.00; 79.00" instead of one number. The normalized tables answer it without special handling.`,
    });
  }

  return { anomalies, hasSheetRows };
}

/**
 * The live catalog for the tables this step built: the five normalized tables
 * and the flat sheet they came from.
 *
 * Constraints come from `pg_get_constraintdef`, so the answer is the database's
 * own definition rather than a copy in code that could drift from the
 * migrations.
 */
export async function describeSchema(): Promise<SchemaTable[]> {
  return withDatabase(async (client) => {
    const columns = await client.query<{
      table_schema: string;
      table_name: string;
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
      ordinal_position: number;
    }>(
      `select table_schema, table_name, column_name, data_type,
              is_nullable, column_default, ordinal_position
         from information_schema.columns
        where table_schema = 'sales'
           or (table_schema = 'staging' and table_name = 'flat_sales')
        order by table_schema, table_name, ordinal_position`,
    );

    const constraints = await client.query<{
      table_schema: string;
      table_name: string;
      definition: string;
    }>(
      `select n.nspname as table_schema,
              c.relname as table_name,
              pg_get_constraintdef(con.oid) as definition
         from pg_constraint con
         join pg_class c on c.oid = con.conrelid
         join pg_namespace n on n.oid = c.relnamespace
        where (n.nspname = 'sales'
               or (n.nspname = 'staging' and c.relname = 'flat_sales'))
          and con.contype in ('p', 'f', 'u')
        order by n.nspname, c.relname, con.contype, con.conname`,
    );

    const order = [
      "sales.customers",
      "sales.categories",
      "sales.products",
      "sales.orders",
      "sales.order_items",
      "staging.flat_sales",
    ];

    const tables = new Map<string, SchemaTable>();
    for (const row of columns.rows) {
      const key = `${row.table_schema}.${row.table_name}`;
      const table = tables.get(key) ?? {
        schema: row.table_schema,
        table: row.table_name,
        columns: [],
        constraints: [],
      };
      table.columns.push({
        name: row.column_name,
        type: row.data_type,
        nullable: row.is_nullable === "YES",
        default: row.column_default,
      });
      tables.set(key, table);
    }

    for (const row of constraints.rows) {
      const key = `${row.table_schema}.${row.table_name}`;
      tables.get(key)?.constraints.push(row.definition);
    }

    return [...tables.entries()]
      .sort(([a], [b]) => {
        const indexA = order.indexOf(a);
        const indexB = order.indexOf(b);
        return (indexA === -1 ? order.length : indexA) -
          (indexB === -1 ? order.length : indexB);
      })
      .map(([, table]) => table);
  });
}
