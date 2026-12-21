import { Client } from "pg";

const client = new Client({ connectionString: process.env.DATABASE_URL_OWNER });
client.on("error", (error) => {
  console.error("connection error:", error.message);
});

const heading = (text) => console.log(`\n=== ${text} ===`);

async function show(label, sql, params = []) {
  const { rows } = await client.query(sql, params);
  console.log(`\n${label}`);
  console.table(rows);
  return rows;
}

await client.connect();
// Row-level security is forced on every business table, so this owner-side
// script sets the demo company for its transaction just as the tools do. The
// simulations below use savepoints inside this transaction and are all rolled
// back at the end, so the demo data is never changed.
await client.query("begin");
await client.query("select set_config('app.tenant_id', $1, true)", [
  "stockroom-demo",
]);
try {
  heading("The imported sheet");
  await show("Shape", `
    select count(*)::int as rows,
           count(distinct order_id)::int as orders,
           count(distinct customer_email)::int as customers,
           min(order_date)::text as first_order,
           max(order_date)::text as last_order
    from staging.flat_sales
  `);

  heading("1NF violation: several products in one cell");
  await show("Rows with a multi-product cell", `
    select row_id, order_id, product_name, category, unit_price, quantity
    from staging.flat_sales
    where position('; ' in product_name) > 0
    order by row_id
  `);

  heading("Update anomaly: one customer, repeated on every row");
  await show("Acme Hardware's city", `
    select customer_city, count(*)::int as rows, count(distinct order_id)::int as orders
    from staging.flat_sales
    where customer_email = 'ops@acmehardware.example'
    group by customer_city
    order by customer_city
  `);

  await show("Wireless Mouse's price", `
    select unit_price, count(*)::int as rows, count(distinct order_id)::int as orders
    from staging.flat_sales
    where product_name = 'Wireless Mouse'
    group by unit_price
    order by unit_price
  `);

  console.log("\nSimulate Acme moving to Round Rock and updating only one row:");
  await client.query("savepoint simulate_update");
  try {
    const updated = await client.query(`
      update staging.flat_sales
      set customer_city = 'Round Rock'
      where row_id = (
        select min(row_id) from staging.flat_sales
        where customer_email = 'ops@acmehardware.example'
          and customer_city = 'Austin'
      )
      returning row_id
    `);
    console.log(`updated row ${updated.rows[0]?.row_id} only`);
    await show("Acme Hardware's city after that one-row update", `
      select customer_city, count(*)::int as rows
      from staging.flat_sales
      where customer_email = 'ops@acmehardware.example'
      group by customer_city
      order by customer_city
    `);
  } finally {
    await client.query("rollback to savepoint simulate_update");
  }

  heading("Insert anomaly: a customer cannot exist without an order line");
  await client.query("savepoint simulate_insert");
  try {
    await client.query("savepoint before_rejected_insert");
    try {
      await client.query(`
        insert into staging.flat_sales (order_id)
        values ('SO-2026-0099')
      `);
    } catch (error) {
      console.log(`Rejected: ${error.code} ${error.message}`);
      await client.query("rollback to savepoint before_rejected_insert");
    }

    console.log("\nTo add Pinecrest Outfitters before they order, the sheet forces placeholders:");
    await client.query(`
      insert into staging.flat_sales
        (order_id, order_date, customer_name, customer_email, customer_city,
         product_name, category, unit_price, quantity)
      values
        ('SO-2026-0099', '2026-12-13', 'Pinecrest Outfitters',
         'hello@pinecrest.example', 'Boise', 'TBD', 'TBD', '0.00', '0')
    `);
    await show("What had to be invented", `
      select order_id, customer_name, customer_email, customer_city,
             product_name, category, unit_price, quantity
      from staging.flat_sales
      where customer_email = 'hello@pinecrest.example'
    `);
  } finally {
    await client.query("rollback to savepoint simulate_insert");
  }

  heading("Delete anomaly: deleting an order line deletes the customer or product");
  await client.query("savepoint simulate_delete_customer");
  try {
    await show("Granite Works before", `
      select customer_name, customer_email, customer_city, order_id, product_name
      from staging.flat_sales
      where customer_email = 'accounts@graniteworks.example'
    `);
    const deleted = await client.query(`
      delete from staging.flat_sales
      where customer_email = 'accounts@graniteworks.example'
      returning row_id
    `);
    console.log(`deleted ${deleted.rowCount} row(s)`);
    await show("Granite Works after (the customer is gone)", `
      select customer_name, customer_email, customer_city, order_id, product_name
      from staging.flat_sales
      where customer_email = 'accounts@graniteworks.example'
    `);
  } finally {
    await client.query("rollback to savepoint simulate_delete_customer");
  }

  await client.query("savepoint simulate_delete_product");
  try {
    await show("Whiteboard (6 ft) before", `
      select row_id, order_id, product_name, unit_price
      from staging.flat_sales
      where product_name = 'Whiteboard (6 ft)'
    `);
    const deleted = await client.query(`
      delete from staging.flat_sales
      where product_name = 'Whiteboard (6 ft)'
      returning row_id
    `);
    console.log(`deleted ${deleted.rowCount} row(s)`);
    await show("Whiteboard (6 ft) after (the product is gone)", `
      select row_id, order_id, product_name, unit_price
      from staging.flat_sales
      where product_name = 'Whiteboard (6 ft)'
    `);
  } finally {
    await client.query("rollback to savepoint simulate_delete_product");
  }
} finally {
  await client.query("rollback").catch(() => {});
  await client.end();
}
