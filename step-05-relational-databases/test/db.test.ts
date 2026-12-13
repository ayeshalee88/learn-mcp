import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDatabase } from "../src/db";

/**
 * Proof that the Worker can reach Neon with node-postgres.
 *
 * These tests only run when `.dev.vars.test` holds a real `DATABASE_URL`;
 * otherwise they are skipped and the rest of the suite still runs. The schema
 * itself is reset and migrated by `test/global-setup.ts` before the run.
 */

const connectionString = env.DATABASE_URL;
const databaseConfigured =
  typeof connectionString === "string" &&
  connectionString.startsWith("postgres") &&
  !connectionString.includes("replace-me") &&
  !connectionString.includes("ep-xxx");

describe.skipIf(!databaseConfigured)("Neon Postgres from the Worker", () => {
  it("opens a TLS connection and reads the migrated schema", async () => {
    const rows = await withDatabase(async (client) => {
      const result = await client.query<{ schema_name: string }>(
        "select schema_name from information_schema.schemata where schema_name = $1",
        ["sales"],
      );
      return result.rows;
    });

    expect(rows).toEqual([{ schema_name: "sales" }]);
  });

  it("round-trips a parameterized value inside a transaction it rolls back", async () => {
    const note = "O'Brien; drop table sales.orders; --";

    const rows = await withDatabase(async (client) => {
      await client.query("begin");
      try {
        await client.query(
          "create table sales.migration_spike (id integer primary key, note text not null)",
        );
        await client.query(
          "insert into sales.migration_spike (id, note) values ($1, $2)",
          [1, note],
        );
        const result = await client.query<{ note: string }>(
          "select note from sales.migration_spike where id = $1",
          [1],
        );
        return result.rows;
      } finally {
        // Postgres DDL is transactional, so the table disappears too; the test
        // branch is left exactly as the migrations made it.
        await client.query("rollback");
      }
    });

    expect(rows).toEqual([{ note }]);
  });
});
