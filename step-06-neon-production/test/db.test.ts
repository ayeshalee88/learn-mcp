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
        // The Worker's least-privilege role cannot create objects in sales, so
        // prove parameterization with a typed select inside the transaction.
        const result = await client.query<{ note: string }>(
          "select $1::text as note",
          [note],
        );
        return result.rows;
      } finally {
        await client.query("rollback");
      }
    });

    expect(rows).toEqual([{ note }]);
  });
});
