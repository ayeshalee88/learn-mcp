import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";

/**
 * Applies the numbered SQL files in `db/migrations/` once each, in order, and
 * records what ran in a `db_migrations` table.
 *
 * Why a runner in this project instead of a database tool: the files, the
 * order and the record are what the exam asks a candidate to reason about, and
 * a learner should be able to read every line that changes their schema. It
 * also runs the same files against a throwaway test branch, the dev branch and
 * the branch that is being graded, so those three cannot drift.
 *
 * It runs on the learner's machine with Node, never inside the Worker: the
 * Worker only reads data, and the owner connection string never becomes a
 * Worker secret. The rules it enforces:
 *
 * - One transaction per file, so a failed migration leaves no half-applied
 *   schema (Postgres DDL is transactional).
 * - An advisory lock, so two runs cannot apply the same file at once.
 * - A checksum per applied file, so editing a migration that already ran is
 *   refused instead of silently skipped. Add a new numbered file instead.
 * - Forward only: there are no down migrations. A mistake is fixed by the next
 *   numbered file, which is what a production team has to do too.
 */

// `fileURLToPath` (not `.pathname`) gives a normal Windows path such as
// C:\...\db\migrations, which `node:fs` can read without surprises.
const MIGRATIONS_DIR = fileURLToPath(
  new URL("../db/migrations/", import.meta.url).href,
);
// Any stable number works; it only has to be the same for every migrator of
// this database.
const ADVISORY_LOCK_KEY = 721087;
// The demo company the seed migration loads. Row-level security is forced on
// every business table, so a migration that reads or writes business rows must
// set a company for its transaction just as the tools do. On Neon the owner
// role also has BYPASSRLS, but setting it here keeps the migration files
// correct on a role that does not.
const MIGRATION_TENANT = "stockroom-demo";

export type MigrateOptions = {
  databaseUrl: string;
  dryRun?: boolean;
  /** Stop after this file name, for example "0002_flat_sales.sql". */
  to?: string;
  migrationsDir?: string;
  log?: (message: string) => void;
};

export type MigrateResult = {
  applied: string[];
  alreadyApplied: string[];
};

type AppliedMigration = {
  name: string;
  checksum: string;
};

function checksumOf(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

async function migrationFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory);
  return entries.filter((name) => name.endsWith(".sql")).sort();
}

export async function migrate({
  databaseUrl,
  dryRun = false,
  to,
  migrationsDir = MIGRATIONS_DIR,
  log = console.log,
}: MigrateOptions): Promise<MigrateResult> {
  const files = await migrationFiles(migrationsDir);

  if (to !== undefined && !files.includes(to)) {
    throw new Error(
      `--to ${to} is not a migration file. Expected one of: ${files.join(", ")}`,
    );
  }

  const client = new Client({ connectionString: databaseUrl });
  // Every Client gets an error listener: a socket that drops mid-migration
  // emits 'error', and an unhandled one would crash the process with no
  // explanation of which file was running.
  client.on("error", (error: Error) => {
    console.error("Migration connection error:", error.message);
  });

  await client.connect();

  try {
    await client.query("select pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);

    await client.query(`
      create table if not exists db_migrations (
        name text primary key,
        checksum text not null,
        applied_at timestamptz not null default now()
      )
    `);

    const { rows } = await client.query<AppliedMigration>(
      "select name, checksum from db_migrations order by name",
    );
    const applied = new Map(rows.map((row) => [row.name, row.checksum]));

    const appliedNow: string[] = [];
    const alreadyApplied: string[] = [];

    for (const file of files) {
      const sql = await readFile(join(migrationsDir, file), "utf8");
      const checksum = checksumOf(sql);
      const previous = applied.get(file);

      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new Error(
            `${file} was edited after it was applied. Databases already have the old version, so a new numbered migration is the only safe way to change it.`,
          );
        }
        alreadyApplied.push(file);
        continue;
      }

      if (dryRun) {
        log(`Would apply ${file}`);
        appliedNow.push(file);
      } else {
        await client.query("begin");
        try {
          await client.query(
            "select set_config('app.tenant_id', $1, true)",
            [MIGRATION_TENANT],
          );
          await client.query(sql);
          await client.query(
            "insert into db_migrations (name, checksum) values ($1, $2)",
            [file, checksum],
          );
          await client.query("commit");
        } catch (error) {
          await client.query("rollback");
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`${file} failed and was rolled back: ${reason}`);
        }
        log(`Applied ${file}`);
        appliedNow.push(file);
      }

      if (to !== undefined && file === to) {
        break;
      }
    }

    return { applied: appliedNow, alreadyApplied };
  } finally {
    // Unlock and close whatever happened, so a failed run does not leave the
    // connection (and the lock) open.
    await client.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]).catch(() => {});
    await client.end().catch(() => {});
  }
}

type MigrateTarget = "production" | "dev";

function parseArgs(argv: string[]): {
  dryRun: boolean;
  to?: string;
  target: MigrateTarget;
  help: boolean;
} {
  let dryRun = false;
  let to: string | undefined;
  let target: MigrateTarget = "production";

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--to") {
      to = argv[index + 1];
      index += 1;
    } else if (arg !== undefined && arg.startsWith("--to=")) {
      to = arg.slice("--to=".length);
    } else if (arg === "--target") {
      const value = argv[index + 1];
      if (value !== "production" && value !== "dev") {
        throw new Error('--target must be "production" or "dev".');
      }
      target = value;
      index += 1;
    } else if (arg !== undefined && arg.startsWith("--target=")) {
      const value = arg.slice("--target=".length);
      if (value !== "production" && value !== "dev") {
        throw new Error('--target must be "production" or "dev".');
      }
      target = value;
    } else {
      return { dryRun, to, target, help: true };
    }
  }

  return { dryRun, to, target, help: false };
}

async function main(): Promise<void> {
  const { dryRun, to, target, help } = parseArgs(process.argv.slice(2));

  if (help) {
    console.log(
      [
        "Usage: npm run db:migrate -- [--dry-run] [--to <file>] [--target <production|dev>]",
        "",
        "Applies db/migrations/*.sql in order, once each, and records them in",
        "the db_migrations table. Reads DATABASE_URL_OWNER from db/.env by",
        "default, or DEV_DATABASE_URL_OWNER with --target dev.",
        "",
        "  --dry-run             List the files that would run, without changing anything",
        "  --to FILE             Stop after FILE",
        "  --target production   Use DATABASE_URL_OWNER (the default)",
        "  --target dev          Use DEV_DATABASE_URL_OWNER",
      ].join("\n"),
    );
    return;
  }

  // The owner URL: migrations create schema, so they cannot run as the
  // read-only connector role the Worker uses.
  const envVar =
    target === "dev" ? "DEV_DATABASE_URL_OWNER" : "DATABASE_URL_OWNER";
  const databaseUrl = process.env[envVar];
  if (databaseUrl === undefined || databaseUrl === "" || databaseUrl === "replace-me") {
    throw new Error(
      `${envVar} is not set. Put the ${target} branch's direct (non-pooled) owner connection string in db/.env; see db/.env.example.`,
    );
  }

  const result = await migrate({ databaseUrl, dryRun, to });
  const verb = dryRun ? "would apply" : "applied";
  console.log(
    `Migrations done: ${result.applied.length} ${verb}, ${result.alreadyApplied.length} already applied.`,
  );
}

// Only run when invoked as a script, so tests and the test setup can import
// `migrate()` without starting a migration.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
