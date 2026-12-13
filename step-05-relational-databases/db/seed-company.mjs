// Copies the demo company's sales data into a real company, so the user who
// signs in to this server sees the same year of orders through the tools.
//
// The migrations load the sample data once, under the company id
// "stockroom-demo" (see 0004_third_normal_form.sql). That company is not a
// Better Auth company, so no signed-in person ever resolves to it: a user's
// token carries their own company, and the tools scope every query by it.
// Seeding copies the demo rows into the caller's company, ids and all, which
// is safe because every key starts with org_id.
//
// Run it as the database owner (DATABASE_URL_OWNER in db/.env), because the
// app role this step documents only reads:
//
//   npm run db:seed -- <your-company-id>
//
// Find the company id with who_am_i in a client connected to this server (the
// orgId it returns), or read it from the auth database (remote by default,
// --local for the D1 that cf dev uses):
//
//   npx cf d1 query <auth-database-id> --sql "select organizationId, userId, role from member"
//
// The id is in cloudflare.config.ts as the AUTH_DB binding.

import { Client } from "pg";

const DEMO_ORG_ID = "stockroom-demo";

function fail(message) {
  console.error(`\n${message}\n`);
  process.exit(1);
}

const orgId = (process.argv[2] ?? process.env.MY_ORG_ID ?? "").trim();

if (orgId === "") {
  fail(
    [
      "Usage: npm run db:seed -- <your-company-id>",
      "",
      "The company id is the orgId that who_am_i returns, or the organizationId",
      'column of the member table in the auth D1 database:',
      "",
      '  npx cf d1 query <auth-database-id> --sql "select organizationId, userId, role from member"',
    ].join("\n"),
  );
}

if (orgId === DEMO_ORG_ID) {
  fail(
    `"${DEMO_ORG_ID}" is the demo company the migrations already filled. Pass your own company id, so the demo's rows are copied somewhere a signed-in user can see them.`,
  );
}

const databaseUrl = process.env.DATABASE_URL_OWNER;

if (typeof databaseUrl !== "string" || databaseUrl === "") {
  fail(
    "DATABASE_URL_OWNER is not set. Add the branch's direct (owner) connection string to db/.env; see db/.env.example.",
  );
}
if (databaseUrl.includes("replace-me") || databaseUrl.includes("ep-xxx")) {
  fail(
    "DATABASE_URL_OWNER is still a placeholder. Put the real branch owner URL in db/.env, then run this again.",
  );
}

const client = new Client({ connectionString: databaseUrl });
client.on("error", (error) => {
  console.error("Connection error:", error.message);
});

try {
  await client.connect();
} catch (error) {
  fail(
    `Could not connect to Neon: ${error.message}\nCheck DATABASE_URL_OWNER in db/.env, and that the branch is awake.`,
  );
}

/**
 * One entry per table, in an order the foreign keys allow: a customer before
 * an order that points at it, a product before an order line. `on conflict do
 * nothing` makes a re-run harmless: the second run copies nothing.
 */
const COPIES = [
  {
    table: "customers",
    columns: "customer_id, name, email, city, created_at",
  },
  {
    table: "categories",
    columns: "category_id, name",
  },
  {
    table: "products",
    columns: "product_id, category_id, name, list_price",
  },
  {
    table: "orders",
    columns: "order_id, customer_id, order_date",
  },
  {
    table: "order_items",
    columns: "order_id, line_no, product_id, quantity, unit_price",
  },
];

try {
  const demo = await client.query(
    "select count(*)::int as customers from sales.customers where org_id = $1",
    [DEMO_ORG_ID],
  );

  if (demo.rows[0].customers === 0) {
    fail(
      "The demo company has no data, so there is nothing to copy. Run `npm run db:migrate` first, with DATABASE_URL_OWNER pointing at the same branch as this script.",
    );
  }

  const target = await client.query(
    "select count(*)::int as customers from sales.customers where org_id = $1",
    [orgId],
  );

  if (target.rows[0].customers > 0) {
    // Distinguish "I already seeded this company" from "this company has its
    // own data", because copying demo ids into a populated company would
    // attach demo orders to whichever customer happened to have id 1.
    const overlap = await client.query(
      `select count(*)::int as seeded
         from sales.customers demo
        where demo.org_id = $2
          and exists (
            select 1 from sales.customers mine
             where mine.org_id = $1 and mine.email = demo.email
          )`,
      [orgId, DEMO_ORG_ID],
    );

    if (
      overlap.rows[0].seeded === demo.rows[0].customers &&
      target.rows[0].customers === demo.rows[0].customers
    ) {
      console.log(
        `Company ${orgId} already has the demo data (${demo.rows[0].customers} customers); nothing to do.`,
      );
      process.exit(0);
    }

    fail(
      `Company ${orgId} already has ${target.rows[0].customers} customer(s) that are not the demo's. This script only seeds an empty company, because reusing the demo's ids in a populated company would link the wrong customer to the wrong order. Nothing was changed.`,
    );
  }

  await client.query("begin");
  try {
    const copied = {};
    for (const { table, columns } of COPIES) {
      const result = await client.query(
        `insert into sales.${table} (org_id, ${columns})
         select $1, ${columns} from sales.${table} where org_id = $2
         on conflict do nothing`,
        [orgId, DEMO_ORG_ID],
      );
      copied[table] = result.rowCount;
    }
    await client.query("commit");

    const counts = await client.query(
      `select
         (select count(*)::int from sales.customers where org_id = $1) as customers,
         (select count(*)::int from sales.categories where org_id = $1) as categories,
         (select count(*)::int from sales.products where org_id = $1) as products,
         (select count(*)::int from sales.orders where org_id = $1) as orders,
         (select count(*)::int from sales.order_items where org_id = $1) as order_items`,
      [orgId],
    );
    const totals = counts.rows[0];

    console.log(`Seeded company ${orgId} from the demo company:`);
    console.log(
      `  inserted ${copied.customers} customers, ${copied.categories} categories, ${copied.products} products, ${copied.orders} orders, ${copied.order_items} order lines`,
    );
    console.log(
      `  the company now has ${totals.customers} customers, ${totals.categories} categories, ${totals.products} products, ${totals.orders} orders, ${totals.order_items} order lines`,
    );
    console.log(
      "  sign in again (or reconnect the client) if the tools still show an empty company.",
    );
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
} finally {
  await client.end();
}
