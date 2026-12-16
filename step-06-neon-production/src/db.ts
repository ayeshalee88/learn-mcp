import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";

/**
 * Opens one connection to Neon for the length of a tool call.
 *
 * The Worker reaches Neon through its `HYPERDRIVE` binding: Cloudflare pools
 * connections to the origin database and hands this call a connection string.
 * Locally the binding's local connection string comes from
 * `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.env` (or
 * `.env.test` for tests); no database password belongs in the Worker config.
 *
 * Workers can create or discard an isolate at any time, so this server keeps no
 * pool in module scope: a pool would belong to one copy of the Worker and be
 * lost with it. Instead every call opens a Client, runs its queries and closes
 * it in `finally`, while Hyperdrive does the pooling at the edge.
 *
 * The `error` listener matters: without it, a socket that drops during a query
 * becomes an unhandled error that kills the request with no useful message.
 */
export async function withDatabase<T>(
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const connectionString = env.HYPERDRIVE.connectionString;

  if (
    typeof connectionString !== "string" ||
    connectionString === "" ||
    connectionString.includes("replace-me")
  ) {
    throw new Error(
      "HYPERDRIVE has no connection string. Set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env for local runs, or create and bind a Hyperdrive config before deploying.",
    );
  }

  const client = new Client({ connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon connection error:", error.message);
  });

  await client.connect();

  try {
    return await run(client);
  } finally {
    await client.end().catch((error: unknown) => {
      console.error(
        "Closing the Neon connection failed:",
        error instanceof Error ? error.message : String(error),
      );
    });
  }
}

/**
 * Runs a tool call inside one transaction scoped to a single company.
 *
 * `set_config('app.tenant_id', $1, true)` sets the company for this transaction
 * only (`true` means local), so a pooled Hyperdrive connection never carries
 * one request's company into the next request. Row-level security policies
 * compare `org_id` with `current_setting('app.tenant_id', true)`, and a missing
 * setting makes them fail closed. The company comes from the verified token,
 * never from a tool argument or from SQL text.
 */
export async function forTenant<T>(
  orgId: string,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  return withDatabase(async (client) => {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true)", [
        orgId,
      ]);
      const result = await run(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch((rollbackError: unknown) => {
        console.error(
          "Rolling back the tenant transaction failed:",
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError),
        );
      });
      throw error;
    }
  });
}

/**
 * Runs one parameterized query and returns its rows.
 *
 * Every value a query needs arrives as a parameter, never as text joined into
 * the SQL, so a value can never change the shape of the statement.
 */
export async function queryDatabase<T extends QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withDatabase(async (client) => {
    const result = await client.query<T>(sql, params);
    return result.rows;
  });
}
