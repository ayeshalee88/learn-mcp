import { bindings, defineConfig } from "cf/config";

const DEPLOYED_ORIGIN = "https://learn-mcp-step-05.aleeayesha929.workers.dev";

/**
 * The Worker's configuration, in TypeScript so the type checker sees every
 * binding before a deploy. `cf` reads this file for dev, build and deploy.
 *
 * Secrets (`BETTER_AUTH_SECRET` and the Neon `DATABASE_URL`) are declared with
 * `bindings.secret()`: the values live in `.dev.vars` locally and in Worker
 * secrets when deployed, never in this file or the repository.
 */
export default defineConfig(({ mode }) => ({
  worker: {
    name: "learn-mcp-step-05",
    // The newest date this project's local Workers runtime (workerd, built
    // 2026-12-08) supports; a newer date makes `cf dev` and the tests refuse to
    // start. Raise it when the runtime is updated. Node.js compatibility is on
    // by default for dates from 2026-08-04, so no compatibility flag is needed.
    compatibilityDate: "2026-12-08",
    entrypoint: "src/index.ts",
    // Run the Worker beside the auth database. D1's primary for this database
    // is in Cloudflare's Singapore data centre, and the OAuth token grant makes
    // a long chain of small queries; from the default location (next to the
    // caller) that chain can outlast a client's connect deadline. Pinning the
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
        name: "learn-mcp-step-05-auth",
        id: "512a5dbd-417b-47e6-97ea-435246cdca06",
      }),
      // The notes example, still served until step 5's sales data replaces it.
      NOTES: bindings.kv({
        id: "0008c8d43a1341a2b6098087c8ff4bf9",
      }),
      // Neon Postgres, the business database from step 5 on. A secret, not a
      // plain text binding, because it holds the database password.
      DATABASE_URL: bindings.secret(),
    },
  },
}));
