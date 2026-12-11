Live MCP URL: (not deployed yet; put the deployed `/mcp` URL here after step 7)

# Step 05 notes

## What changed from step 04

Write two or three sentences: the notes still work, but business data now lives
in Neon, sign-in data stays in D1, and the next prompts replace the KV notes
tools with sales data.

## Neon setup

Which project, which branch (`step-05`), which dev branch you experiment on, and
where the connection string lives (`.dev.vars` locally, a Worker secret when
deployed). Never paste the connection string here.

## The flat spreadsheet and its anomalies

Link or describe `staging.flat_sales`, then show one update anomaly, one insert
anomaly and one delete anomaly you found with your own queries.

## First normal form (1NF)

The rule in your own words, the exact columns in the flat table that break it,
and the migration that fixes it.

## Second normal form (2NF)

The rule in your own words, the columns that depend on only part of a composite
key, and the migration that fixes it.

## Third normal form (3NF)

The rule in your own words, the columns that depend on another non-key column,
and the migration that fixes it. End with `customers`, `categories`, `products`,
`orders` and `order_items`.

## The copy we keep on purpose

Why `order_items.unit_price` stays even though 3NF would move it, and what goes
wrong if the invoice reads the catalog price instead.

## Schema and migrations

The table list with keys, the `org_id`/company-in-every-key design, the
constraints (NOT NULL, CHECK, UNIQUE, foreign keys), and how the migration
runner records which files ran.

## ER diagram

```mermaid
erDiagram
    %% Replace this with your real diagram (the prompt asks for it in this file).
```

## The three read-only tools

`describe_schema`, `answer_business_question` and `compare_designs`: what each
one returns, when the model should pick it, and why none of them takes SQL.

## Testing in Claude and ChatGPT

What you tried in each client, what the model got right or wrong, and the live
`/mcp` URL you tested against.

## Practice answers

`Practice: 1 ?, 2 ?, 3 ?, 4 ?, 5 ?, 6 ?, 7 ?, 8 ?, 9 ?, 10 ?, 11 ?, 12 ?, 13 ?, 14 ?, 15 ?`

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
