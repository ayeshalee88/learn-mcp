import type { Client } from "pg";
import { forTenant } from "./db";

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

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;

export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

export type OrderListInput = {
  from?: string;
  to?: string;
  customerEmail?: string;
  productName?: string;
  limit: number;
  cursor?: string;
};

export type OrderListItem = {
  orderId: string;
  orderDate: string;
  customerName: string;
  customerEmail: string;
  lines: number;
  units: number;
  total: number;
};

export type OrderPage = {
  orders: OrderListItem[];
  nextCursor?: string;
  truncated: boolean;
};

export type SalesSummaryInput = {
  groupBy: SummaryGroup;
  limit: number;
};

export type SalesSummary = ResultTable & {
  groupBy: SummaryGroup;
};

export type CreateOrderItemInput = {
  productName: string;
  quantity: number;
};

export type CreateOrderInput = {
  customerEmail: string;
  orderDate: string;
  items: CreateOrderItemInput[];
};

export type CreatedOrderItem = {
  lineNo: number;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
};

export type CreatedOrder = {
  orderId: string;
  orderDate: string;
  customerName: string;
  customerEmail: string;
  lines: number;
  units: number;
  total: number;
  items: CreatedOrderItem[];
};

export type CreateOrderResult =
  | { outcome: "created"; order: CreatedOrder }
  | { outcome: "invalid"; message: string };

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

/** True for a real calendar date in YYYY-MM-DD form (rejects 2026-02-30). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
  );
}

const ORDER_CURSOR_PREFIX = "orders.v1.";
const MAX_ORDER_CURSOR_LENGTH = 1024;

type OrderCursor = {
  orderDate: string;
  orderId: string;
};

/**
 * The cursor is the keyset position of the last order on a page: newest first
 * by (order_date, order_id). Keyset paging does not slow down on later pages
 * the way OFFSET does, and an order inserted while the caller pages cannot
 * shift rows onto a later page twice.
 */
export function encodeOrderCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ d: orderDate, i: orderId }),
  );
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  const base64 = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${ORDER_CURSOR_PREFIX}${base64}`;
}

/** Returns null for anything this server did not issue as an orders cursor. */
export function decodeOrderCursor(cursor: string): OrderCursor | null {
  if (
    !cursor.startsWith(ORDER_CURSOR_PREFIX) ||
    cursor.length > MAX_ORDER_CURSOR_LENGTH
  ) {
    return null;
  }

  const base64 = cursor
    .slice(ORDER_CURSOR_PREFIX.length)
    .replace(/-/g, "+")
    .replace(/_/g, "/");

  if (base64 === "") {
    return null;
  }

  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(base64 + padding);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const { d, i } = parsed as { d?: unknown; i?: unknown };
    if (typeof d !== "string" || !isIsoDate(d)) {
      return null;
    }
    if (typeof i !== "string" || i.length === 0 || i.length > 200) {
      return null;
    }
    return { orderDate: d, orderId: i };
  } catch {
    return null;
  }
}

type OrderListRow = {
  order_id: string;
  order_date: string;
  customer_name: string;
  customer_email: string;
  lines: number;
  units: number;
  total: number;
};

/**
 * Lists this company's orders, newest first, one row per order.
 *
 * Every filter is a bound parameter and every table is joined on org_id as
 * well as its key. The product filter selects whole orders that contain that
 * product (via EXISTS), so an order's totals still cover all of its lines
 * rather than only the matching product. The page asks for one extra row to
 * learn whether a next cursor exists without running a second query.
 */
export async function listOrders(
  orgId: string,
  input: OrderListInput,
): Promise<OrderPage> {
  const cursor =
    input.cursor === undefined ? null : decodeOrderCursor(input.cursor);
  if (input.cursor !== undefined && cursor === null) {
    throw new Error("listOrders received a cursor it did not issue.");
  }

  const params: unknown[] = [orgId];
  const addParam = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const conditions: string[] = [];

  if (input.from !== undefined) {
    conditions.push(
      `orders.order_date >= ${addParam(input.from)}::date`,
    );
  }
  if (input.to !== undefined) {
    conditions.push(`orders.order_date <= ${addParam(input.to)}::date`);
  }
  if (input.customerEmail !== undefined) {
    conditions.push(
      `lower(customers.email) = lower(${addParam(input.customerEmail)})`,
    );
  }
  if (input.productName !== undefined) {
    const productParam = addParam(input.productName);
    conditions.push(`exists (
      select 1
        from sales.order_items matching_items
        join sales.products matching_products
          on matching_products.org_id = matching_items.org_id
         and matching_products.product_id = matching_items.product_id
       where matching_items.org_id = $1
         and matching_items.order_id = orders.order_id
         and lower(matching_products.name) = lower(${productParam})
    )`);
  }
  if (cursor !== null) {
    const dateParam = addParam(cursor.orderDate);
    const idParam = addParam(cursor.orderId);
    conditions.push(
      `(orders.order_date, orders.order_id) < (${dateParam}::date, ${idParam})`,
    );
  }

  const limitParam = addParam(input.limit + 1);
  const filters =
    conditions.length === 0
      ? ""
      : `\n      and ${conditions.join("\n      and ")}`;
  const sql = `
    select
      orders.order_id,
      orders.order_date::text as order_date,
      customers.name as customer_name,
      customers.email as customer_email,
      count(*)::int as lines,
      sum(items.quantity)::int as units,
      round(sum(items.quantity * items.unit_price), 2)::float8 as total
    from sales.orders orders
    join sales.customers customers
      on customers.org_id = orders.org_id
     and customers.customer_id = orders.customer_id
    join sales.order_items items
      on items.org_id = orders.org_id
     and items.order_id = orders.order_id
    where orders.org_id = $1${filters}
    group by
      orders.org_id,
      orders.order_id,
      orders.order_date,
      customers.name,
      customers.email
    order by orders.order_date desc, orders.order_id desc
    limit ${limitParam}
  `;

  return forTenant(orgId, async (client) => {
    const result = await client.query<OrderListRow>(sql, params);
    const truncated = result.rows.length > input.limit;
    const rows = truncated ? result.rows.slice(0, input.limit) : result.rows;
    const last = rows[rows.length - 1];
    const nextCursor =
      truncated && last !== undefined
        ? encodeOrderCursor(last.order_date, last.order_id)
        : undefined;

    return {
      orders: rows.map((row) => ({
        orderId: row.order_id,
        orderDate: row.order_date,
        customerName: row.customer_name,
        customerEmail: row.customer_email,
        lines: row.lines,
        units: row.units,
        total: row.total,
      })),
      truncated,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}

const SUMMARY_QUESTIONS: Record<SummaryGroup, QuestionName> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

/**
 * Totals this company's sales by month, product or customer.
 *
 * Each choice runs the same fixed query as the matching question in
 * `answer_business_question`, so the two tools can never drift apart.
 */
export async function getSalesSummary(
  orgId: string,
  input: SalesSummaryInput,
): Promise<SalesSummary> {
  const question = SUMMARY_QUESTIONS[input.groupBy];
  const table = await forTenant(orgId, (client) =>
    runQuestion(client, NORMALIZED_LINES, orgId, {
      question,
      limit: input.limit,
    }),
  );
  return { groupBy: input.groupBy, ...table };
}

export const MAX_ORDER_ITEMS = 50;
export const MAX_ITEM_QUANTITY = 10_000;

type CustomerRow = {
  customer_id: number;
  name: string;
  email: string;
};

type ProductRow = {
  product_id: number;
  name: string;
  list_price: string;
};

/** Returns a message the model can act on, or null when the order is usable. */
function validateCreateOrderInput(input: CreateOrderInput): string | null {
  if (!isIsoDate(input.orderDate)) {
    return "orderDate must be a real calendar date in YYYY-MM-DD format, for example 2026-12-21.";
  }

  const customerEmail = input.customerEmail.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
    return `customerEmail "${customerEmail}" is not an email address. Pass the customer's email as stored in the customers table.`;
  }

  if (input.items.length === 0) {
    return 'create_order needs at least one item. Call it again with items such as [{"productName":"Wireless Mouse","quantity":2}].';
  }
  if (input.items.length > MAX_ORDER_ITEMS) {
    return `create_order accepts at most ${MAX_ORDER_ITEMS} different products in one order. Split this into smaller orders.`;
  }

  const seen = new Set<string>();
  for (const item of input.items) {
    const productName = item.productName.trim();
    if (productName === "") {
      return "Every item needs a productName. Pass the product's exact name as the catalogue stores it.";
    }
    if (
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_ITEM_QUANTITY
    ) {
      return `The quantity for "${productName}" must be a whole number from 1 to ${MAX_ITEM_QUANTITY}.`;
    }

    const key = productName.toLowerCase();
    if (seen.has(key)) {
      return `items lists "${productName}" more than once. Combine the quantities into one item and call create_order again.`;
    }
    seen.add(key);
  }

  return null;
}

function newOrderId(orderDate: string): string {
  const year = orderDate.slice(0, 4);
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const suffix = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `SO-${year}-${suffix}`;
}

/**
 * Creates one order and all of its lines in a single transaction.
 *
 * Validation happens inside the same transaction as the writes: the customer
 * and every product must belong to the caller's company, quantities and names
 * are checked, and the line price is copied from `sales.products.list_price`
 * at this moment. An invalid input returns a message and writes nothing; a
 * database failure throws, and `forTenant` rolls the whole order back, so an
 * order header can never survive without its lines.
 */
export async function createOrder(
  orgId: string,
  input: CreateOrderInput,
): Promise<CreateOrderResult> {
  const problem = validateCreateOrderInput(input);
  if (problem !== null) {
    return { outcome: "invalid", message: problem };
  }

  const customerEmail = input.customerEmail.trim();
  const itemNames = input.items.map((item) => item.productName.trim());
  const lowerNames = itemNames.map((name) => name.toLowerCase());

  return forTenant(orgId, async (client) => {
    const customerResult = await client.query<CustomerRow>(
      `select customer_id, name, email
         from sales.customers
        where org_id = $1
          and lower(email) = lower($2)
        limit 1`,
      [orgId, customerEmail],
    );
    const customer = customerResult.rows[0];
    if (customer === undefined) {
      return {
        outcome: "invalid" as const,
        message: `No customer with email "${customerEmail}" exists in your company. Check the address with list_orders or answer_business_question (question "best_customers"), then call create_order again.`,
      };
    }

    const productResult = await client.query<ProductRow>(
      `select product_id, name, list_price::text as list_price
         from sales.products
        where org_id = $1
          and lower(name) = any($2::text[])`,
      [orgId, lowerNames],
    );
    const productsByName = new Map(
      productResult.rows.map((row) => [row.name.toLowerCase(), row]),
    );

    const missing: string[] = [];
    const lines: Array<{
      product: ProductRow;
      quantity: number;
      unitPriceCents: number;
    }> = [];

    for (const item of input.items) {
      const productName = item.productName.trim();
      const product = productsByName.get(productName.toLowerCase());
      if (product === undefined) {
        missing.push(productName);
        continue;
      }
      lines.push({
        product,
        quantity: item.quantity,
        unitPriceCents: Math.round(Number(product.list_price) * 100),
      });
    }

    if (missing.length > 0) {
      const names = missing.map((name) => `"${name}"`).join(", ");
      return {
        outcome: "invalid" as const,
        message: `No product named ${names} exists in your company. Check the exact names with get_sales_summary (groupBy "product") or answer_business_question (question "top_products"), then call create_order again.`,
      };
    }

    const orderId = newOrderId(input.orderDate);
    await client.query(
      `insert into sales.orders (org_id, order_id, customer_id, order_date)
       values ($1, $2, $3, $4::date)`,
      [orgId, orderId, customer.customer_id, input.orderDate],
    );

    // One statement inserts every line. The price comes from the catalogue row
    // read above, never from the model or a total it calculated.
    const values: string[] = [];
    const itemParams: unknown[] = [orgId, orderId];
    for (const [index, line] of lines.entries()) {
      const lineNoParam = itemParams.push(index + 1);
      const productParam = itemParams.push(line.product.product_id);
      const quantityParam = itemParams.push(line.quantity);
      const priceParam = itemParams.push(line.product.list_price);
      values.push(
        `($1, $2, $${lineNoParam}, $${productParam}, $${quantityParam}, $${priceParam})`,
      );
    }

    await client.query(
      `insert into sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       values ${values.join(", ")}`,
      itemParams,
    );

    const items: CreatedOrderItem[] = lines.map((line, index) => ({
      lineNo: index + 1,
      productName: line.product.name,
      quantity: line.quantity,
      unitPrice: line.unitPriceCents / 100,
      lineTotal: (line.unitPriceCents * line.quantity) / 100,
    }));
    const totalCents = lines.reduce(
      (sum, line) => sum + line.unitPriceCents * line.quantity,
      0,
    );
    const units = lines.reduce((sum, line) => sum + line.quantity, 0);

    return {
      outcome: "created" as const,
      order: {
        orderId,
        orderDate: input.orderDate,
        customerName: customer.name,
        customerEmail: customer.email,
        lines: items.length,
        units,
        total: totalCents / 100,
        items,
      },
    };
  });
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
export async function describeSchema(orgId: string): Promise<SchemaTable[]> {
  return forTenant(orgId, async (client) => {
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
