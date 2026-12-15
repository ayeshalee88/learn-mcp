Live MCP URL: https://learn-mcp-step-05.aleeayesha929.workers.dev/mcp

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
deploy branch is `step-05`, a fresh branch created from `main`; the five
migrations created `sales` and `staging` there and loaded the demo year, and
the Worker reads it through the branch's **pooled** endpoint. The dev branch is
`step-05-dev`. The connection strings live in git-ignored files: `db/.env`
holds `DATABASE_URL_OWNER` (the deploy branch's direct endpoint, used by the
migration runner and the seed script), `DEPLOY_DATABASE_URL` (the pooled
endpoint the Worker uses) and `DEV_DATABASE_URL_OWNER` (the dev branch, kept for
experiments). `.dev.vars` holds the local Worker secrets; its `DATABASE_URL`
currently names the deploy branch, because `cf` takes a new Worker's secrets
from that file at the first deploy. No connection string is in this file or in
Git.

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

Deployed on 13 December 2026 as `learn-mcp-step-05` at
`https://learn-mcp-step-05.aleeayesha929.workers.dev/mcp`, after applying the
five Neon migrations to the `step-05` branch and the auth migration to the
remote D1 database. The Worker uses Smart Placement
(`placement: { region: "aws:ap-southeast-1" }`): the auth database's primary is
in Singapore and the token grant makes many small queries, so running beside it
keeps the connector's connect step inside its deadline. Current version:
`e22259c4-968c-4f6f-a129-50d55b5d9b6d`. An unauthenticated `GET /mcp` returns
401 and `/.well-known/oauth-protected-resource` returns the server's metadata,
so the route is live before sign-in.

**In Claude**, six prompts against this server:

1. *"Who am I?"* — called `who_am_i` and returned the user id, the company id
   and the role `admin`.
2. *"Use describe_schema to show me every table in the sales database, with its
   columns, primary and foreign keys, and indexes. Then explain in one paragraph
   why the keys are shaped that way."* — called `describe_schema` and named
   `sales.customers`, `sales.categories`, `sales.products`, `sales.orders`,
   `sales.order_items` and `staging.flat_sales`. It said the tool does not
   report an index catalog, so the indexes it listed were the ones implied by
   the primary and unique keys.
3. *"Use answer_business_question with question = "monthly_revenue" and limit =
   12 to show our revenue for every month. Tell me the total for the year."* —
   called `answer_business_question` with `monthly_revenue`: twelve rows, 64
   orders, 34,175.95 for the year.
4. *"Which five products earned the most revenue? Use answer_business_question
   with question = "top_products" and limit = 5. Include units sold and
   revenue."* — called `answer_business_question` with `top_products`: 27-inch
   Monitor, Ergonomic Chair, Shelving Unit, Standing Desk and Barcode Scanner,
   23,017 together.
5. *"The old spreadsheet showed one customer in two different cities. Use
   compare_designs with question = "sales_by_city" to run it against the flat
   sheet and the normalized tables, and explain exactly which rows disagree and
   why the flat design allows it."* — called `compare_designs`, named
   `staging.flat_sales` and `sales.customers`, and traced the disagreement to
   order `SO-2026-0015`, which the sheet files under Dallas.
6. *"Which month brought in the most revenue this year, and how did revenue
   break down month by month?"* — made no new tool call; it reused the earlier
   `monthly_revenue` result and charted it (November, 4,530.00).

The capture for 4 (`top_products`) is not in this folder.

**In ChatGPT**, two prompts, both against the same connector:

1. *"Use the Learn MCP Step 05 connector. Call describe_schema and list the
   tables with their primary and foreign keys. Then call answer_business_question
   with question = "best_customers" and limit = 5. Show the exact result in a
   table and do not add any calculations of your own."* — called both tools and
   named the same six tables. The five customers came back as Northwind
   6,335.00 over 8 orders, Bluebird 5,365.94 over 8, Delta 4,581.44 over 8,
   Cedar 4,577.40 over 8 and Acme 3,723.22 over 9, with `truncated: true`.
2. *"Call who_am_i, then call answer_business_question with question =
   "monthly_revenue" and limit = 12. Show the exact tool result and do not
   recompute any totals."* — called both tools and returned the twelve rows as
   they came from the server. They add up to 34,175.95 over 64 orders, the same
   figures Claude reported, and ChatGPT added no totals of its own.

Acme is the useful cross-check: 9 orders and 3,723.22 is exactly what
`compare_designs` counts for Austin in `claude-4.png`.

**What the screenshots show:**

- `claude.png` — `describe_schema` in Claude: the five `sales` tables and
  `staging.flat_sales` with their keys, and why `org_id` leads every key.
- `claude-2.png` — `monthly_revenue` for the twelve months, with the year total
  34,175.95.
- `claude-3.png` — `who_am_i` in Claude.
- `claude-4.png` — `compare_designs` on `sales_by_city`, the Austin/Dallas
  disagreement behind `SO-2026-0015`.
- `claude-5.png` — the month-by-month follow-up, charted from the earlier
  `monthly_revenue` result.
- `chatgpt.png` — the schema keys and `best_customers` in ChatGPT.
- `chatgpt-2.png` — `who_am_i` and the `monthly_revenue` rows in ChatGPT,
  exactly as the tool returned them.

## Running it

From `step-05-relational-databases/`:

| Command | What it does |
| --- | --- |
| `npm install` | installs the pinned dependencies |
| `npm run dev` | runs the Worker locally with `cf dev`; point the MCP Inspector at its `/mcp` |
| `npm test` | runs the Vitest suite in the Workers runtime |
| `npm run db:migrate` | applies `db/migrations/` in order, one transaction per file, recording each checksum in `db_migrations` |
| `npm run db:seed -- <company-id>` | copies the `stockroom-demo` rows into a company |
| `npm run deploy` | deploys the Worker as `learn-mcp-step-05` |
| `npm run typecheck` | regenerates the Worker types and runs `tsc` |

`npm test` needs `.dev.vars.test`, whose `DATABASE_URL` names a separate Neon
branch, because `test/global-setup.ts` drops and rebuilds the `sales` and
`staging` schemas before it runs; never point it at the deploy branch. Deployed
secrets come from `cf workers secrets update`, local ones from `.dev.vars`, and
both stay out of Git.

## Practice answers

`Practice: 1 C, 2 A, 3 D, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C, 11 D, 12 C, 13 B, 14 B, 15 A`

## Reflection

- **What I learned:** Each fact should live in one place. Normalizing the sales sheet into customers, categories, products, orders and order_items removed the two-cities and two-prices problems, and putting org_id in every key keeps one company's rows away from another's. The tools run fixed SQL, so the model never writes any.
- **What was hard and how I got past it:** The connector failed to connect from Claude even though sign-in worked. I measured each stage and found the token request took about 10 seconds, right at Claude's deadline, because the auth database sits far from the Worker. I fixed it with Smart Placement and accepted that the sales tools are a little slower until Hyperdrive in step 6. ChatGPT also got a total wrong when it summarised, so I used prompts that ask it not to recompute numbers.
- **What I will learn next on my own:** Hyperdrive and row-level security in step 6, so the database itself refuses cross-company reads and the connection to Neon is faster.
