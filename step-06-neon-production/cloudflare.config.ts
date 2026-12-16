import { bindings, defineConfig } from "cf/config";

const DEPLOYED_ORIGIN = "https://learn-mcp-step-06.aleeayesha929.workers.dev";

/**
 * The Worker's configuration, in TypeScript so the type checker sees every
 * binding before a deploy. `cf` reads this file for dev, build and deploy.
 *
 * Secrets (`BETTER_AUTH_SECRET`) are declared with `bindings.secret()`: the
 * value lives in `.dev.vars` locally and in Worker secrets when deployed, never
 * in this file or the repository. The hyperdrive binding carries no password:
 * Cloudflare stores it in the Hyperdrive config, and locally the connection
 * string comes from CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE in
 * the git-ignored `.env`/`.env.test` files.
 */
export default defineConfig(({ mode }) => ({
  worker: {
    name: "learn-mcp-step-06",
    // Set to the day this step was created. Node.js compatibility is on by
    // default for dates from 2026-08-04, so no compatibility flag is needed.
    compatibilityDate: "2026-12-15",
    entrypoint: "src/index.ts",
    // Run the Worker beside the auth database. This D1 database's primary is in
    // Cloudflare's APAC region, and the OAuth token grant makes a long chain of
    // small queries; from the default location (next to the caller) that chain
    // can outlast a client's connect deadline. Pinning the
    // Worker near the database makes each query cheap. The trade-off is that
    // sales tools now cross the Pacific to Neon (us-west-2); step 6's Hyperdrive
    // is what removes that cost. `aws:ap-southeast-1` is AWS Singapore, the
    // nearest supported region to D1's primary.
    placement: { region: "aws:ap-southeast-1" },
    observability: {
      enabled: true,
    },
    env: {
      // The public origin clients reach. Better Auth uses it as the OAuth
      // issuer and to build the MCP resource identifier, so it must be the URL
      // the connector actually calls. Vitest runs in "test" mode and `cf dev`
      // in "development", so both stay on localhost; only a build (production)
      // uses the deployed origin.
      BETTER_AUTH_URL: bindings.text(
        mode === "production" ? DEPLOYED_ORIGIN : "http://localhost:8787",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),
      // Better Auth's own database: users, sessions, companies, members and
      // OAuth clients. Never business data (that lives in Neon), so a migration
      // here can never lock a table the tools depend on. Local dev and the
      // tests use their own copy of it.
      AUTH_DB: bindings.d1({
        name: "learn-mcp-step-06-auth",
        id: "d0599468-3b48-48f8-8379-e2b6d0b6708b",
      }),
      // The notes example, still served alongside step 5's sales data.
      NOTES: bindings.kv({
        id: "a71021a7ea934d2b9383ca14162d1467",
      }),
      // Neon Postgres, the business database from step 5 on, reached through
      // Hyperdrive so Cloudflare pools connections in front of Neon. Replace
      // the placeholder id with the id printed by `npx cf hyperdrive create`.
      // Query caching is off in that Hyperdrive config: the cache keys on SQL
      // text and parameters, not on session settings such as `app.tenant_id`.
      // Row-level security makes the same query return different rows per
      // company, so a cached result for one company could otherwise be served
      // to another company that runs the same query with the same parameters.
      HYPERDRIVE: bindings.hyperdrive({
        id: "replace-me-with-hyperdrive-config-id",
        dev: {
          // Only a fallback so tests can start and skip when no `.env` exists.
          // The real local connection string is read from
          // CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
          connectionString: "postgresql://replace-me",
        },
      }),
    },
  },
}));
