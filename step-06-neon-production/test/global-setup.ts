import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { migrate } from "../scripts/migrate";

/**
 * Prepares the dedicated Neon branch the tests run against.
 *
 * A wrong SQL statement is exactly what a mock cannot catch, so the database
 * tests talk to real Postgres. This setup runs once, in Node, before any test
 * worker starts: it drops the schemas the migrations own and applies every
 * migration again, so each run begins from a known state. The branch is
 * disposable by design and must never hold data worth keeping.
 *
 * `db/.env` supplies `TEST_DATABASE_URL` (the branch's direct endpoint as its
 * owner). The Worker itself reaches the same branch through the Hyperdrive
 * binding's local connection string,
 * `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.env.test`
 * (a git-ignored file), as the connector role. When the values are still
 * placeholders the tests are skipped, so a fresh clone can run the rest of the
 * suite before Neon is set up.
 */

const ENV_FILE = fileURLToPath(new URL("../db/.env", import.meta.url).href);

function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    const equals = trimmed.indexOf("=");
    if (equals === -1) {
      continue;
    }
    const key = trimmed.slice(0, equals).trim();
    const value = trimmed
      .slice(equals + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    values[key] = value;
  }

  return values;
}

function isConfigured(value: string | undefined): value is string {
  return !(
    value === undefined ||
    value === "" ||
    value === "replace-me" ||
    value.includes("ep-xxx")
  );
}

export async function setup(): Promise<void> {
  let databaseUrl: string | undefined;

  try {
    databaseUrl = parseEnvFile(await readFile(ENV_FILE, "utf8")).TEST_DATABASE_URL;
  } catch {
    // db/.env is optional: tests that don't touch the database never need it.
  }

  if (!isConfigured(databaseUrl)) {
    console.warn(
      "[test db] TEST_DATABASE_URL is not set in db/.env, so the database tests will be skipped. Add the test branch's direct owner URL to db/.env and its connector-role URL to CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in .env.test, then run npm test again.",
    );
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  // Without an error listener a dropped socket would surface as an unhandled
  // error and hide which statement failed.
  client.on("error", (error: Error) => {
    console.error("[test db] connection error:", error.message);
  });

  await client.connect();
  try {
    // Drop what the migrations created, so a run always starts from the files.
    // `if exists` keeps the first run (empty branch) quiet.
    await client.query("drop schema if exists sales cascade");
    await client.query("drop schema if exists staging cascade");
    await client.query("drop table if exists db_migrations");
  } finally {
    await client.end();
  }

  const result = await migrate({
    databaseUrl,
    log: (message) => console.log(`[test db] ${message}`),
  });

  // Objects that would step around row-level security if the connector could
  // reach them. They are created after the migrations, as the owner, so the
  // gap tests prove both the current grants and the default privileges a
  // future migration inherits (book lesson 19.10). The test schemas are
  // dropped on the next run, so these probes never outlive the test branch.
  const probeClient = new Client({ connectionString: databaseUrl });
  probeClient.on("error", (error: Error) => {
    console.error("[test db] probe connection error:", error.message);
  });
  await probeClient.connect();
  try {
    await probeClient.query(`
      create function staging.gap_probe_function()
      returns integer
      language sql
      security definer
      as 'select 1'
    `);
    await probeClient.query(`
      create view staging.gap_probe_view as
      select org_id from sales.orders
    `);
    await probeClient.query(`
      create materialized view staging.gap_probe_matview as
      select org_id from sales.orders
    `);
  } finally {
    await probeClient.end();
  }

  console.log(
    `[test db] ready: ${result.applied.length} migration(s) applied to the test branch.`,
  );
}
