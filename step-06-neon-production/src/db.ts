import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";

/**
 * Opens one connection to Neon for the length of a tool call.
 *
 * Workers can create or discard an isolate at any time, so this server keeps no
 * pool in module scope: a pool would belong to one copy of the Worker and be
 * lost with it. Instead every call opens a Client, runs its queries and closes
 * it in `finally`. Step 6 puts Hyperdrive in front of this, which is what makes
 * that pattern cheap at production traffic; until then a Neon pooled endpoint
 * absorbs the connection churn.
 *
 * The `error` listener matters: without it, a socket that drops during a query
 * becomes an unhandled error that kills the request with no useful message.
 */
export async function withDatabase<T>(
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const connectionString = env.DATABASE_URL;

  if (typeof connectionString !== "string" || connectionString === "") {
    throw new Error(
      "DATABASE_URL is not set. Put the Neon connection string in .dev.vars for local runs, or set it as a Worker secret before deploying.",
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
