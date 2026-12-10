import { env } from "cloudflare:workers";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./auth/cimd-transport";

/**
 * Better Auth is this server's authorization server.
 *
 * Claude and ChatGPT run OAuth when a user adds the connector: they discover
 * this server, register themselves, send the user here to sign in and consent,
 * and then send a signed access token with every MCP request. Better Auth owns
 * all of that; our tools only ever read the verified result.
 *
 * It runs inside the Worker, beside `/mcp`, and keeps users, sessions,
 * companies and OAuth clients in D1 (env.AUTH_DB). Business data never lives
 * there: from step 5 it goes to Neon.
 */

/**
 * The public origin. `wrangler.jsonc` sets it per environment, because the
 * OAuth issuer and the token audience must both be exactly the URL clients
 * call; a mismatch is what makes a valid token fail the audience check.
 */
const baseURL = env.BETTER_AUTH_URL;

/**
 * Where Better Auth answers: `/api/auth` plus its own endpoints. It is a
 * constant because three things have to agree on it: this config, the router
 * in `src/index.ts`, and the issuer we verify tokens against.
 */
export const AUTH_BASE_PATH = "/api/auth";

/**
 * The token issuer: the authorization server's own URL, which is the origin
 * plus the base path. Every access token carries it as `iss`, and verification
 * compares it exactly, so it is exported rather than retyped.
 */
export const issuer = `${baseURL}${AUTH_BASE_PATH}`;

/**
 * The protected resource identifier: this server's own `/mcp` URL.
 * Access tokens are bound to it as their `aud`, so a token minted for another
 * server (or for a different step) cannot be replayed here.
 */
export const resource = `${baseURL}/mcp`;

/**
 * The company a user connects as. Step 04 gives every user one personal
 * company, so this is their first membership. From step 7, when a user can
 * belong to several companies, the choice made on the picker page replaces it.
 *
 * Read from D1 rather than from the session so the answer cannot go stale
 * between signing in and consenting.
 */
async function companyOf(userId: string): Promise<string | undefined> {
  const row = await env.AUTH_DB.prepare(
    "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1",
  )
    .bind(userId)
    .first<{ organizationId: string }>();

  return row?.organizationId;
}

export const auth = betterAuth({
  // Where this auth server lives. It is the OAuth issuer in every token and in
  // every discovery document, so it must be the origin clients actually reach.
  baseURL,
  // The path Better Auth answers on. Set explicitly so the router and the issuer
  // share one value instead of each assuming the library default.
  basePath: AUTH_BASE_PATH,
  // Signs sessions, tokens and the signed `oauth_query` that travels between
  // our sign-in, consent and authorize pages. Set with `wrangler secret put`
  // in production and in `.dev.vars` locally; never commit it.
  secret: env.BETTER_AUTH_SECRET,
  // D1, through Better Auth's built-in adapter. Tables hold auth data only.
  database: env.AUTH_DB,
  // Browser requests from our own origin are trusted; anything else is not.
  trustedOrigins: [baseURL],
  // Sign-in with an email address and a password, so the bootcamp needs no
  // email provider and no social app registration. The sign-up form on
  // /sign-in creates the account the first time a user connects.
  emailAndPassword: {
    enabled: true,
  },
  // The JWT plugin publishes /token for session JWTs. We only want its signing
  // keys and the /jwks endpoint a resource server verifies with, so the extra
  // endpoint is switched off instead of left as a second way to mint tokens.
  disabledPaths: ["/token"],
  plugins: [
    // Provides the stable signing key behind ID tokens and access tokens, and
    // the JWKS that this same Worker verifies them with. `disableSettingJwtHeader`
    // stops it attaching a session JWT to every response.
    jwt({ disableSettingJwtHeader: true }),

    // The OAuth server for MCP. `mcp()` is the OAuth provider configured for
    // MCP, so there is no second `oauthProvider()` plugin.
    mcp({
      // The audience every access token is issued for, and the resource named
      // in the RFC 9728 metadata clients discover after a 401.
      resource,
      // Where an unauthenticated user is sent to sign in, and where they
      // approve the client. Both are pages this Worker serves.
      loginPage: "/sign-in",
      consentPage: "/consent",
      // Client ID Metadata Documents are the 2026-07-28 way for a client to
      // identify itself. Dynamic Client Registration stays available only as
      // the fallback the spec still allows, for older clients; it is never
      // enabled implicitly.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // Some clients omit `application_type` and use a localhost or custom
      // scheme callback, which the `web` default rejects. `infer` treats those
      // as native clients instead of failing the registration.
      clientRegistrationDefaultApplicationType: "infer",
      // A dynamically registered client gets only these scopes. `offline_access`
      // is what lets a connector refresh its token without a new sign-in.
      clientRegistrationDefaultScopes: [
        "openid",
        "profile",
        "email",
        "offline_access",
      ],
      // Add the company to the access token as `org_id`. Our tools read it from
      // the verified token and never take a company ID as an argument.
      //
      // Step 04 resolves it here, from the user's single membership, rather
      // than from a consent "reference": with one company there is nothing to
      // choose, and a token minted after the membership changed cannot carry a
      // stale company. Step 07 adds a picker page and a consent reference for
      // users who belong to several.
      customAccessTokenClaims: async ({ user }) => {
        // A client-credentials token has no user behind it, and no company.
        if (!user) return {};
        const orgId = await companyOf(user.id);
        return orgId === undefined ? {} : { org_id: orgId };
      },
    }),

    // Accepts Client ID Metadata Documents, so a client can identify itself
    // with a URL it hosts instead of registering first. The transport above is
    // the Workers-safe fetcher; the profile pins the CIMD draft MCP references.
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),

    // Companies (tenants), their members and roles. Better Auth's default
    // creator role is `owner`; this step teaches two roles, `member` and
    // `admin`, so the person who creates a company is its `admin`. That keeps
    // every later admin check a single comparison, and matches what the step
    // promises. Step 07 revisits roles when a user can belong to several
    // companies and members are invited.
    organization({
      creatorRole: "admin",
    }),
  ],
  databaseHooks: {
    user: {
      create: {
        // Every user needs a company before they can connect a client, because
        // a token without a company cannot be scoped to one. So the first
        // sign-in creates a personal company and makes the user its owner.
        after: async (user) => {
          try {
            await auth.api.createOrganization({
              body: {
                name: `${user.name.trim() || user.email.split("@")[0]}'s company`,
                // Slugs must be unique and URL-safe; the user ID keeps it so.
                slug: `personal-${crypto.randomUUID().slice(0, 8)}`,
                userId: user.id,
              },
            });
          } catch (error) {
            // A failure here must not fail the sign-up itself: the account and
            // session are already written. Log it so the missing company is
            // visible instead of silently turning into a 403 later. Log the
            // message, not the error object, which can carry the bound SQL
            // parameters (the person's name and email).
            const reason =
              error instanceof Error ? error.message : String(error);
            console.error("Could not create a personal company", user.id, reason);
          }
        },
      },
    },
  },
});

export type Auth = typeof auth;
