Live MCP URL: (not deployed yet; put the deployed `/mcp` URL here after step 7)

# Step 05 notes

## What changed from step 04

The notes tools and their KV store still work, but business data now lives in
Neon Postgres: the sales spreadsheet, and the normalized tables the tools read.
Sign-in data (users, companies, members, OAuth clients) stays in D1, so a
schema change in Neon can never lock a table that authentication depends on.
The three read-only sales tools now read the Neon tables (see below), and the
notes tools stay until a later prompt retires them.

## Neon setup

A Neon project with a branch `step-05` and a dev branch to experiment on. The
dev branch is what `db/.env` and `.dev.vars` point at while building; the
`step-05` branch is what gets deployed. The connection strings live in
git-ignored files: `db/.env` holds the owner URL used by the migration runner
(and `TEST_DATABASE_URL` for the test branch), `.dev.vars` holds the app URL
the Worker uses locally, and the deployed Worker gets its URL as the
`DATABASE_URL` Worker secret. No connection string is in this file or in Git.

## The flat spreadsheet and its anomalies

`staging.flat_sales` (migration `0001_flat_sales.sql`) holds 2026 as it arrived:
114 rows, 64 orders, 10 customers, 13 products in 5 categories, from
2026-01-06 to 2026-12-09. One row is one order line, and the customer's name,
email and city and the product's name, category and price are repeated on every
row. Four rows hold several products in one cell, for example
`Standing Desk; Monitor Arm` with `349.00; 79.00` and `2; 2`; that is why
`unit_price` and `quantity` had to be text.

**Update anomaly.** Acme Hardware appears in Austin on 15 rows and Dallas on 1
(order `SO-2026-0015`). Fixing the one row in front of you leaves the other 15
unchanged: after `update ... set customer_city = 'Round Rock' where row_id = 1`
the company is in three cities at once. The price has the same shape: the ten
Wireless Mouse lines say 24.99 and the July one says 29.99, and no row can say
which is the catalogue price.

**Insert anomaly.** Every column is `not null`, so a customer cannot be added
before they order:

```sql
insert into staging.flat_sales (order_id) values ('SO-2026-0099');
-- ERROR 23502: null value in column "order_date" ... violates not-null constraint
```

Adding Pinecrest Outfitters forces a fabricated order: product `TBD`, category
`TBD`, price `0.00`, quantity `0`. The same happens in reverse for a product
nobody has ordered yet.

**Delete anomaly.** Granite Works' only line is `SO-2026-0062`; deleting it
removes the customer's name, email and city, because they had no row of their
own. Deleting the Whiteboard line removes the product and its price from the
sheet entirely.

## First normal form (1NF)

**The rule.** Each column holds a single value, there are no repeating groups
such as a list in a cell, and every row can be identified by a key.

**The columns that break it.** In `staging.flat_sales`, `product_name`,
`category`, `unit_price` and `quantity` hold lists in the four rows that came
from a merged spreadsheet cell. The table also had no key for a line: `order_id`
repeats across an order's lines and nothing numbered them.

**The migration.** `0002_first_normal_form.sql` creates
`staging.flat_sales_1nf` with one product per row and the key
`(order_id, line_no)`. `unnest(...) with ordinality` turns each list into rows,
pairing each product with its own category, price and quantity. `line_no` is
assigned in sheet order within each order, and the price and quantity columns
become `numeric(10, 2)` and `integer`.

| | flat sheet | 1NF |
| --- | --- | --- |
| rows | 114 | 118 |
| lists left in a cell | 4 | 0 |

The bundle row became two lines:

| order_id | line_no | product_name | category | unit_price | quantity |
| --- | --- | --- | --- | --- | --- |
| SO-2026-0008 | 1 | Standing Desk | Furniture | 349.00 | 2 |
| SO-2026-0008 | 2 | Monitor Arm | Accessories | 79.00 | 2 |

If a cell's lists had different lengths, `unnest` would pair a value with NULL
and the `not null` checks would stop the migration, which is the right outcome:
that sheet needs a person, not a guess.

## Second normal form (2NF)

**The rule.** When the key has more than one column, every other column must
depend on the whole key, not on part of it.

**The columns that break it.** In `staging.flat_sales_1nf` the key is
`(order_id, line_no)`. `customer_name`, `customer_email` and `customer_city`
depend on `order_id` alone, which is only part of the key. They are facts about
the order, and they were copied once per line: 118 copies of 64 orders'
customer details.

**The migration.** `0003_second_normal_form.sql` creates two tables:
`staging.orders_2nf`, keyed by `order_id`, holding the order date and the
customer facts; and `staging.order_lines_2nf`, still keyed by
`(order_id, line_no)`, holding the product, quantity and price with a foreign
key back to the order.

`SO-2026-0001` is now one row in `orders_2nf` and two rows in
`order_lines_2nf`, instead of two rows carrying the same customer twice. An
address change now touches one row per order rather than one per line, but a
customer with 8 orders still has 8 copies of their city.

## Third normal form (3NF)

**The rule.** No non-key column depends on another non-key column. Each fact is
stored once, in the table for the thing it describes.

**The columns that break it.**

- In `staging.orders_2nf`, `customer_city` (and name and email) describe the
  customer, not the order: `order_id` → `customer_email` → `customer_city` is a
  transitive dependency, copied once per order.
- In `staging.order_lines_2nf`, `category` describes the product, not the line:
  `(order_id, line_no)` → `product_name` → `category`, copied once per line
  sold.

**The migration.** `0004_third_normal_form.sql` creates five tables in `sales`
and loads the sheet into them:

| Table | Key | Points at |
| --- | --- | --- |
| `customers` | `(org_id, customer_id)` | — |
| `categories` | `(org_id, category_id)` | — |
| `products` | `(org_id, product_id)` | `categories`, by `(org_id, category_id)` |
| `orders` | `(org_id, order_id)` | `customers`, by `(org_id, customer_id)` |
| `order_items` | `(org_id, order_id, line_no)` | `orders` and `products`, each by a pair that includes `org_id` |

| | after 2NF | after 3NF |
| --- | --- | --- |
| customer facts | 64 rows | 10 rows |
| category facts | 118 rows | 5 rows |
| product facts | 118 rows | 13 rows |
| lines | 118 | 118 |
| total revenue | 34,175.95 | 34,175.95 |

The update anomaly is gone. One statement fixes Acme's city for every order:

```sql
update sales.customers set city = 'Round Rock'
where org_id = 'stockroom-demo' and email = 'ops@acmehardware.example';
```

After it, every order that joins to this customer reports `Round Rock`. Acme's
two cities became one: the migration takes the city from the customer's most
recent order (Austin, 2026-12-01, after the Dallas order in March). That is a
rule, not a proof; a real import would ask a person which address is right.

The insert anomaly is gone too: a customer or a product has its own table, so
it can exist before it has an order.

## The copy we keep on purpose

`order_items.unit_price` repeats a price that also lives in
`products.list_price`, which looks like a 3NF violation. It is deliberate: the
price charged is a fact about the sale, and an old invoice must not change when
the catalogue price does.

- The catalogue says Wireless Mouse is 24.99, its most recent sale price.
- The July sale `SO-2026-0039` still records 29.99.

`products.list_price` can change freely; history stays put. If an invoice read
the catalogue price instead, every price rise would silently rewrite last
year's revenue. `CHECK (unit_price >= 0)` keeps a negative price out and
`CHECK (quantity > 0)` keeps an empty line out.

## Schema and migrations

Every business row is owned by a company, `org_id`, the tenant from step 4, and
the company is in every key:

- Every primary key starts with `org_id`.
- Every foreign key is a pair that includes `org_id`, for example
  `order_items (org_id, order_id)` → `orders (org_id, order_id)`. `sales` has
  four foreign keys and all four include it.
- Unique rules are per company: `UNIQUE (org_id, email)` and
  `UNIQUE (org_id, name)`, so two companies can both have the same customer
  email or product name.
- Constraints: `NOT NULL` on every business column, `CHECK` on positive
  quantities and prices and on a plausible email, and the foreign keys above.
- Ids are per company: `customer_id 1` in one company and `customer_id 1` in
  another are different rows, because the key is the pair. Step 6 adds
  row-level security so the database applies the company filter itself.

The database proves the company link. This insert names an order that exists,
but in another company:

```sql
insert into sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
values ('other-company', 'SO-2026-0001', 1, 1, 1, 10.00);
-- ERROR 23503: violates foreign key constraint "order_items_org_id_order_id_fkey"
```

A foreign key on `order_id` alone would have accepted it. Pairing `org_id` with
the id is what refuses it. `test/schema.test.ts` checks the four foreign keys,
the sample counts and the 29.99 copy, so the next change cannot quietly undo
them.

The migration runner (`scripts/migrate.ts`, `npm run db:migrate`) applies the
numbered files in `db/migrations/` in order, one transaction per file, and
records each file's name, SHA-256 checksum and time in `db_migrations`. An
edited applied file is refused, because databases already have the old
version; the fix is a new numbered migration.

**Loading the sample data and seeding your company.** The migrations load the
year of sales under a demo company, `stockroom-demo`, which is not a Better
Auth company, so no signed-in person resolves to it. To copy it into your own
company, sign in to this server first (so your company exists in its D1), then:

1. Find your company id: call `who_am_i` in a connected client and copy
   `orgId`, or read the auth database with
   `npx cf d1 query <auth-database-id> --sql "select organizationId, userId, role from member"`.
2. Run `npm run db:seed -- <your-company-id>` with `DATABASE_URL_OWNER` in
   `db/.env` pointing at the branch the server uses. The script copies the demo
   rows, keeping the ids (safe, because `org_id` is in every key); a second run
   copies nothing, and a company that already has its own customers is refused.
3. Reconnect the client, or sign in again, so the tools read your company.

## ER diagram

Every link below is a foreign key of two columns, `(org_id, <id>)`, so it can
only reach a row of the same company.

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    ORDERS ||--|{ ORDER_ITEMS : contains
    CATEGORIES ||--o{ PRODUCTS : groups
    PRODUCTS ||--o{ ORDER_ITEMS : "sold on"

    CUSTOMERS {
        text org_id PK
        integer customer_id PK
        text name
        text email UK
        text city
        timestamptz created_at
    }

    CATEGORIES {
        text org_id PK
        integer category_id PK
        text name UK
    }

    PRODUCTS {
        text org_id PK
        integer product_id PK
        integer category_id FK
        text name UK
        numeric list_price
    }

    ORDERS {
        text org_id PK
        text order_id PK
        integer customer_id FK
        date order_date
    }

    ORDER_ITEMS {
        text org_id PK
        text order_id PK
        integer line_no PK
        integer product_id FK
        integer quantity
        numeric unit_price
    }
```

## The three read-only tools

All three live in `src/sales.ts` (the SQL) and `src/index.ts` (the tool
definitions). Each is registered with `readOnlyHint: true`,
`destructiveHint: false`, `idempotentHint: true` and `openWorldHint: false`, and
each returns a short text answer plus structured content. A database failure
comes back as a readable tool error, not a thrown exception, so the model can
tell the user what to do next.

**`describe_schema`** takes no arguments and reads the live catalog: every
column of the five `sales` tables and `staging.flat_sales`, its type,
nullability and default, and the primary, foreign and unique keys from
`pg_get_constraintdef`. Because it reads the database rather than a copy in
code, it cannot drift from the migrations. It returns schema, never business
rows.

**`answer_business_question`** takes one of ten fixed questions — `monthly_revenue`,
`top_products`, `units_by_product`, `best_customers`, `revenue_by_category`,
`sales_by_city`, `average_order_value`, `largest_orders`,
`customer_order_history` and `product_price_history` — a `limit` from 1 to 50,
and, for the last two, a customer email or product name. Each question is one
SQL statement written and reviewed in `src/sales.ts`. The company is always
`$1` and always comes from the verified token, so a tool cannot name another
company; the model chooses a name from an enum, never SQL, a table or a column.
A question that needs a name and did not get one returns a message saying so
instead of running half a query under `null`.

**`compare_designs`** runs the same fixed question twice: once over the
normalized tables (each join pairs `org_id` with the id, like the foreign keys)
and once over the flat sheet, restricted to the order ids the caller's company
owns — the sheet has no company column, so the company's own orders are the
fair set. It then compares the two results cell by cell and explains why they
differ:

- `repeated_facts`: how many sheet rows repeat how many customers and products.
- `multi_value_cell`: rows holding several products in one cell, so every query
  has to split them first.
- `customer_with_several_cities`: a customer recorded in more than one city.
- `product_with_several_prices`: a product sold at more than one price.
- `query_cannot_run`: a plain revenue total over the sheet fails with `22P02`,
  because a cell holds `349.00; 79.00` rather than one number.
- `company_has_no_orders`: nothing to compare yet, said plainly.

The two designs agree where the data is clean: `monthly_revenue` matches row
for row across all twelve months. They disagree where a fact was copied:
`sales_by_city` gives the sheet an Acme row in Dallas, while the normalized
answer has Acme only in Austin.

`test/sales.test.ts` locks this in against the test branch: the catalog's six
tables and four company-paired foreign keys, every question running for the
demo company, twelve months totalling 34,175.95, the limit and its truncation
notice, Wireless Mouse at 24.99 ten times and 29.99 once, the city comparison
disagreeing, and an empty company being told so.

## Testing in Claude and ChatGPT

Not tested against a client yet: the server is not deployed. Prompt 7 applies
the migrations to the `step-05` branch, sets the `DATABASE_URL` secret,
deploys, and records the prompts tried in each client and the `/mcp` URL used.

## Practice answers

`Practice: 1 ?, 2 ?, 3 ?, 4 ?, 5 ?, 6 ?, 7 ?, 8 ?, 9 ?, 10 ?, 11 ?, 12 ?, 13 ?, 14 ?, 15 ?`

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
