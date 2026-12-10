Live MCP URL: https://learn-mcp-step-04.aleeayesha929.workers.dev/mcp

# Step 04 notes

## What this step's auth does

Claude and ChatGPT are OAuth clients, and this Worker is now both halves of the
exchange:

- **The protected resource** is `/mcp`. A request without a valid access token
  must be refused, and the refusal tells the client where to find the
  authorization server.
- **The authorization server** is Better Auth, mounted under `/api/auth`. It
  publishes the discovery documents, registers clients, shows our own sign-in
  and consent pages, and mints the access token.

The flow when someone adds the connector (the examples use the deployed origin;
locally `BETTER_AUTH_URL` in `.dev.vars` makes it `http://localhost:8787`):

1. The client calls `/mcp` and is refused.
2. It reads `/.well-known/oauth-protected-resource`, which names
   `https://learn-mcp-step-04.aleeayesha929.workers.dev/api/auth` as the
   authorization server.
3. It reads that server's metadata at
   `/.well-known/oauth-authorization-server/api/auth` (RFC 8414's
   path-inserted form, for an issuer with a path) and opens the authorization
   endpoint with PKCE (`S256`).
4. Better Auth does not know the client yet, so it registers it: from the
   client's Client ID Metadata Document, or, for clients that do not publish
   one, through Dynamic Client Registration.
5. The browser lands on `/sign-in` (our page), then `/consent` (our page). The
   two pages post to `/api/auth` and pass the signed `oauth_query` along, so the
   approve button finishes the same authorization request.
6. The client trades the code for an access token at `/api/auth/oauth2/token`.
   The token's `aud` is the `/mcp` URL and it carries `org_id`, the user's
   company.

Everything after step 5 is Better Auth's. Our tools only ever read the verified
result: the user ID, the company from the token, and the role re-read from the
membership table on every request.

## The gate on `/mcp`

One request passes three checks, in this order, and each one can only *remove*
authority:

1. **`requireMcpAuth(auth, …, { issuer, resource })`** verifies the bearer token
   against this Worker's own signing keys: signature, `iss`, `aud` (the `/mcp`
   URL), expiry, and a required `azp` claim. No valid token, no handler. Its
   refusal is a **401** with

   ```
   WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.aleeayesha929.workers.dev/.well-known/oauth-protected-resource/mcp"
   ```

   That header is the whole discovery story: the client reads that document,
   finds the authorization server, and starts sign-in. It is built from the
   configured resource identifier, not from the request's `Host` header, so a
   caller cannot point the client at a metadata document of its choosing.

2. **`identityFromClaims`** reads `sub` and `org_id` out of the verified payload.
   A token missing either is refused with **403** rather than treated as "some
   company": a company that came from nowhere would scope a query to nothing in
   particular, which is worse than saying no.

3. **`findMembership`** re-reads the caller's `role` from the `member` table for
   exactly that user and company, on **every** request. No row means the person
   is no longer a member, so the answer is **403** — a valid token whose
   authority has gone. A D1 failure is **503**, not 403, so a database blip
   never looks like a revoked membership.

The result of all three is put in `authInfo.extra` as `{ userId, orgId, role }`,
and `createServer({ authInfo })` — the factory the handler calls once per
request — turns it into the `caller` that tools close over. So:

- **No tool takes a company or user ID as an argument.** There is nothing for
  the model to get wrong or to invent, and no path where one caller asks for
  another's data by passing an ID.
- **The company comes from the token, the role from the database.** A demotion
  or a removal takes effect on the caller's next request, not when their token
  expires.
- **`who_am_i`** is the tool that makes this visible: it returns the three
  values, so you can confirm in Claude or ChatGPT which company the connector is
  signed in to and what rights it has.

`src/tenant.ts` holds the claim checks and the lookup; `src/index.ts` holds the
gate. The gate lives in the Worker's own `fetch`, so every entry into `/mcp`
passes it, not just the paths a tool happens to use.

## Each config option, and why

In `src/auth.ts`:

| Option | Why |
| --- | --- |
| `baseURL` | The OAuth issuer in every token and discovery document. It must be the origin the connector actually calls; a mismatch is what makes a valid token fail its audience check. Set from `BETTER_AUTH_URL`, which is a Worker variable, so it changes per environment without code changes. |
| `secret` | Signs sessions, access tokens and the signed `oauth_query` that travels between our pages. From `env.BETTER_AUTH_SECRET`: `.dev.vars` locally, `wrangler secret put` in production. |
| `database: env.AUTH_DB` | D1 through Better Auth's built-in adapter. Auth tables only: users, sessions, accounts, companies, members, OAuth clients, tokens, JWKS. Business data moves to Neon in step 5, so a migration here can never lock a table the tools need. |
| `trustedOrigins: [baseURL]` | Our own pages post to `/api/auth` from our origin. Anything else is refused, which is what stops another site from driving the sign-in for us. |
| `emailAndPassword.enabled` | Email and password keeps the step to one system: no email provider, no social app registration, no SSO tenant. The `/sign-in` page offers sign-up on the same form, so the first connection creates the account. |
| `disabledPaths: ["/token"]` | The `jwt()` plugin publishes a `/token` endpoint that mints session JWTs. We only want its signing keys and `/jwks`, so the endpoint is switched off instead of left as a second way to mint tokens. |
| `jwt({ disableSettingJwtHeader: true })` | Provides the signing key behind ID and access tokens and the JWKS this same Worker verifies with. Without the flag it also attaches a session JWT header to every response, which we do not use. |
| `mcp({ resource })` | `mcp()` **is** the OAuth provider configured for MCP, so there is no separate `oauthProvider()` plugin. `resource` is the exact `/mcp` URL: it becomes the token audience and the resource named in the RFC 9728 metadata. |
| `mcp({ loginPage, consentPage })` | Where an unauthenticated browser is sent, and where it approves the client. Both are pages this Worker serves, because a remote MCP server is its own identity provider. |
| `mcp({ allowDynamicClientRegistration, allowUnauthenticatedClientRegistration })` | DCR stays on only as the fallback the spec still allows, for older clients. It is never enabled implicitly. |
| `mcp({ clientRegistrationDefaultApplicationType: "infer" })` | Some clients omit `application_type` and use a localhost or custom-scheme callback, which the `web` default rejects. `infer` treats those as native clients instead of failing the registration. |
| `mcp({ clientRegistrationDefaultScopes })` | A dynamically registered client gets only these scopes. `offline_access` is what lets a connector refresh its token without a second sign-in. |
| `mcp({ customAccessTokenClaims })` | Adds `org_id` to the access token, resolved from the user's single membership at mint time. The company is decided here, not by a tool argument. Returns `{}` for a client-credentials token, which has no user. |
| `cimd({ fetchClientMetadataResource, metadataProfile })` | Client ID Metadata Documents: a client identifies itself with a URL it hosts, so no registration step is needed. The profile pins the CIMD draft that MCP references. `fetchClientMetadataResource` is ours (`src/auth/cimd-transport.ts`) because `@better-auth/cimd/node` needs Node's DNS resolver, which Workers do not have. |
| `jwt`, `organization({ creatorRole: "admin" })` | Companies, members and roles. Better Auth's default creator role is `owner`; the step teaches `member` and `admin`, so the creator is `admin` and an admin check is one comparison. `owner` stays a defined role in Better Auth but nothing is created with it at this step; step 07 revisits roles when a user can belong to several companies. |
| `databaseHooks.user.create.after` | Every user needs a company before they can connect, because a token without a company cannot be scoped to one. The first sign-in creates a personal company and makes the user its admin. A failure is logged rather than failing the sign-up, because the account is already written. |

Two things are deliberately **not** set:

- No `oauthProvider()` alongside `mcp()`: they would be two OAuth servers in one
  Worker.
- No `postLogin.consentReferenceId`: with one company there is nothing to choose
  at consent time. Step 07 adds a picker page and a reference when a user can
  belong to several companies.

## Which registration path Claude and ChatGPT use

**Client ID Metadata Documents (CIMD)** — both publish a metadata document, so
neither needs to register first. Discovery advertises it as
`"client_id_metadata_document_supported": true`.

Dynamic Client Registration is the fallback, advertised as
`"registration_endpoint": ".../api/auth/oauth2/register"`. When you connect, the
way to tell which one was used is the `oauthClient` table: a CIMD client has a
`clientId` that is an `https://` URL and a `clientDiscoveryId`; a DCR client has
a random opaque `clientId`. The end-to-end script in prompt 7 used DCR, so its
rows looked like that; when you connect Claude and ChatGPT for real, check the
table and record which path each one took here.

CIMD is also why `/consent` shows the client's host rather than trusting its
name: a metadata document's name and logo are claims the client makes about
itself. With DCR on, `/oauth2/register` is open to anyone, so the consent page
shows the `client_id` host as text it does not vouch for, and the default scopes
stay minimal.

## Schema: why not `npx auth generate`

`npx auth generate` could not produce this schema, and it is worth knowing why
rather than forcing it:

- It runs in Node. Our config imports `cloudflare:workers` for its bindings, and
  Node cannot load that specifier at all, so the CLI never gets a usable config.
- Even with a stubbed config it would want to introspect D1 to work out what is
  missing, and D1 is only reachable from inside a Worker.

So the SQL was produced by Better Auth's **own** migration compiler, run inside
the Workers runtime by Vitest, then saved as a Wrangler migration. Nothing was
hand-written: every statement came from `getMigrations(auth.options)`.

To regenerate after changing plugins (step 07 will need this), add a temporary
test file, run it, and copy the statements out:

```ts
// test/_schema.test.ts — delete after use
import { getMigrations } from "better-auth/db/migration";
import { it } from "vitest";
import { auth } from "../src/auth";

it("prints the schema", async () => {
  const { compileMigrations } = await getMigrations(auth.options);
  console.log("---SCHEMA-START---");
  console.log(await compileMigrations());
  console.log("---SCHEMA-END---");
});
```

```powershell
npx vitest run test/_schema.test.ts --reporter=verbose --silent=false
```

Then take the `create ...` statements between the two markers into the next
numbered file in `migrations/` (only the statements the change actually adds),
apply it with `wrangler d1 migrations apply`, and delete the test file.

Current state: `migrations/0001_auth.sql` holds 37 statements and creates 15 auth
tables: `user`, `session`, `account`, `verification`, `jwks`, `organization`,
`member`, `invitation`, `oauthClient`, `oauthClientAssertion`,
`oauthClientResource`, `oauthResource`, `oauthAccessToken`, `oauthRefreshToken`
and `oauthConsent`. It is applied **locally** and **remotely**:

```powershell
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
```

## The `zod/v4` alias

Better Auth imports `zod`; the MCP SDK imports `zod/v4`. In Zod 4 they are the
same code behind two entry points, and Wrangler's bundler evaluated the SDK's
schemas before Zod's own module body had run:

```
Uncaught TypeError: ZodLazy is not a constructor
```

The fix is a one-line alias in `wrangler.jsonc`, which gives the bundle a single
copy with a single initialization order:

```jsonc
"alias": { "zod/v4": "zod" }
```

`npm ls zod --all` shows exactly one Zod 4.6.7 in the dependency tree, so the
alias is about entry points, not two installed versions.

## A harmless startup log line

`npm run dev` prints, once per cold start:

```
ERROR [Better Auth]: oauth-provider: could not seed `resources` at startup;
retrying on first resource access. Error: Disallowed operation called within
global scope...
```

Better Auth seeds its `oauthResource` table while the module is being created,
and Workers forbid database I/O outside a handler. It retries on the first
resource access, and that retry works: on the deployed Worker the table was
empty after the first request (a `401` does not touch resources), the first DCR
registration inserted the row, and every later request used it. It is a
Workers-versus-Node difference inside the library, not a misconfiguration on our
side. You do not need to insert the row by hand.

## Changing `BETTER_AUTH_SECRET` breaks the stored signing key

The JWKS private key lives in the `jwks` table, encrypted with
`BETTER_AUTH_SECRET`. Change the secret (a new `.dev.vars` value, or a
`wrangler secret put` with a different one) and the next token exchange fails
with:

```
BetterAuthError: Failed to decrypt private key. Make sure the secret currently
in use is the same as the one used to encrypt the private key.
```

Locally, wipe and re-apply the migration so a fresh key is generated:

```powershell
Remove-Item -Recurse -Force .wrangler/state/v3/d1
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
```

In production, keep the secret you deployed with. If it must change, delete the
row (`DELETE FROM jwks;`) so Better Auth mints a new key pair — every issued
token then stops verifying, and clients sign in once more, which is the correct
outcome for a rotated signing secret.

## Deploying (prompt 7)

What was done, so it is repeatable:

1. **Point `BETTER_AUTH_URL` at the deployed origin.** `wrangler.jsonc` now sets
   `https://learn-mcp-step-04.aleeayesha929.workers.dev`. `.dev.vars` sets
   `BETTER_AUTH_URL=http://localhost:8787`, and a `.dev.vars` value overrides a
   `vars` entry in local development, so `npm run dev` keeps working after the
   deploy. Run `npm run typecheck` afterwards because `wrangler types` regenerates
   the `Env` type from the config.
2. **Set the production secret.** A fresh 32-byte base64 value was generated and
   piped into Wrangler, so it was never printed or written to a file:

   ```powershell
   $secret = node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   $secret | npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret list
   ```

   `secret list` shows names and types only. The local `.dev.vars` secret is a
   different value, as it should be: never reuse it in production.
3. **Deploy** with `npm run deploy`. The D1 schema was already applied remotely
   in prompt 3, so no migration was needed. The Worker serves on
   `https://learn-mcp-step-04.aleeayesha929.workers.dev`.
4. **No manual `oauthResource` insert.** See the startup-log note above.

### Connect each client (the learner's own check)

Add the server as a custom connector and sign in with an email address and
password (the sign-up form creates the account and its personal company on the
first try):

- **claude.ai** — Settings → Connectors → **Add custom connector** → name it
  *Stockroom notes* → URL `https://learn-mcp-step-04.aleeayesha929.workers.dev/mcp`
  → **Add** → **Connect** → create the account or sign in on `/sign-in` →
  approve on `/consent` → ask *"Who am I?"* (`who_am_i`) and *"Create a note that
  says hello"*.
- **Claude Desktop** — Settings → Connectors → **Add custom connector**, same URL
  and the same sign-in. On a fresh install this is the same OAuth flow; the
  browser opens our `/sign-in` page.
- **ChatGPT** — Settings → **Connectors** (Plugins/developer mode) → **Create**
  → name *Stockroom notes* → MCP server URL above → **Connect** → sign in and
  approve. Test this one against the deployed URL only: from `npm run dev`
  ChatGPT's Client ID Metadata Document fetch can get a bot-check page (403).

Take `claude.png` and `chatgpt.png` in this folder once each client shows a
tool result, then record the defence video.

## Verified on the deployed Worker (2026-12-10)

Same checks as the local run, against the deployed origin
`https://learn-mcp-step-04.aleeayesha929.workers.dev`:

- `POST /mcp` with no token → `401` with
  `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-04.aleeayesha929.workers.dev/.well-known/oauth-protected-resource/mcp"`,
  and the metadata document names the same resource and
  `.../api/auth` as the authorization server.
- `/.well-known/oauth-authorization-server/api/auth` → 200,
  `client_id_metadata_document_supported: true`, `S256` only.
- `oauthResource` was empty, then DCR registration with `resource` → `201` and
  the row appeared with a generated id — the lazy seed works in production.
- Full flow for two new users: sign-up → `/consent` → code → token. Each token
  carried its own `org_id`, and the two companies were different.
- `tools/list` → `who_am_i, list_company_members, list_notes, get_note,
  create_note, delete_note`; `who_am_i` → `{"role":"admin", ...}`.
- Alice created a note; Bob's `list_notes` was empty, `get_note` and
  `delete_note` answered "No note with ID …", and `resources/read` returned
  `-32602`. Alice still read her note afterwards.
- `UPDATE member SET role='member'` for Alice in the deployed D1, **same token**:
  `who_am_i` returned `"role":"member"` and `list_company_members` returned
  `{"error":"forbidden","status":403,...}`. This proves the role is re-read per
  request, not trusted from the token.
- The throwaway users, companies, OAuth clients and KV note were deleted
  afterwards. The deployed database keeps the schema, the one `oauthResource`
  row, the signing keys, and your own account and the Claude and ChatGPT client
  rows from testing the connection.

After the prompt 8 fixes were redeployed (version `cb0a067e-635c-45e3-b378-4202d67a746c`):

- `OPTIONS /mcp` with `Origin: https://claude.ai` → `200`, `Access-Control-Allow-Origin: *`,
  and `Authorization` listed in `Access-Control-Allow-Headers`. No token needed.
- `POST /mcp` with no token and the same `Origin` → `401`,
  `Access-Control-Allow-Origin: *`, and `Access-Control-Expose-Headers: WWW-Authenticate`.
- The full two-user flow was run again against the deployed URL and gave the
  same results as above, so wrapping the responses did not break JSON or SSE
  replies. Its users were deleted afterwards.

## Verified locally (2026-12-08 and 2026-12-09)

Auth setup (prompt 4):

- `/.well-known/oauth-protected-resource` and `.../mcp` → 200, naming
  `http://localhost:8787/mcp` and the authorization server.
- `/.well-known/oauth-authorization-server/api/auth` and
  `/api/auth/.well-known/oauth-authorization-server` → 200, with
  `client_id_metadata_document_supported: true`, a `registration_endpoint`,
  `S256` only, and `authorization_code` + `refresh_token` + `client_credentials`.
- DCR registration of a test client → 201, `application_type: "native"`
  inferred from its localhost callback.
- Full flow with a forged browser: authorize → `/sign-in` → sign-in →
  `/consent` (page names the client) → approve → code → token. The token's `aud`
  is `http://localhost:8787/mcp`, `iss` is `http://localhost:8787/api/auth`, and
  the payload carries `org_id`.
- Sign-up through `POST /api/auth/sign-up/email` created the user, a personal
  company, and a `member` row with role `admin`.

The `/mcp` gate (prompt 5), run against the same flow with a **real** token:

- No token → `401`, `WWW-Authenticate: Bearer
  resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"`.
- A token with its last six characters changed → `401`.
- The real token → `200` for `tools/list` (`who_am_i`, `list_notes`,
  `get_note`, `create_note`, `delete_note`) and for `who_am_i`.
- `who_am_i` → `{"userId":"1FpW…","orgId":"H3wi…","role":"admin"}`, and the
  `orgId` is exactly the `org_id` in the token.
- `UPDATE member SET role = 'member'` in D1, **same token**: `who_am_i` then
  returned `"role":"member"`. `DELETE FROM member`, same token: `403
  access_denied` with the "not a member of this company any more" message.

Tests:

- `npm run typecheck`, `npm run typecheck:test` and `npm test` (7 files, 61
  tests) pass.
- The tests drive the real `/mcp` path with forged-but-verified claims
  (`test/support/caller.ts`), so the membership lookup, the tools and KV are the
  production ones; the 401 boundary is tested separately through the Worker's
  own `fetch`.

The local D1 copy was reset afterwards, so the first local sign-in on this
machine creates your own account. The deployed database holds the schema, the
`oauthResource` row and the signing keys, and no users; see the deploy section
above.

## Security review (prompt 8)

Reviewed four areas: token validation, redirect URIs, secret handling and CORS.
Four things needed fixing; the rest held up.

### Fixed

1. **CORS preflight was refused with 401.** `OPTIONS /mcp` went straight to the
   token gate, and a browser never sends `Authorization` on a preflight, so every
   browser-based client failed before its first real request. `src/index.ts` now
   answers `OPTIONS /mcp` through the MCP handler, before the gate; the handler
   owns the CORS policy and still applies its own Host check.
2. **The 401 could not be read from a browser.** The 401/403/503 refusals are
   built before the MCP handler runs, so they had no
   `Access-Control-Allow-Origin`; a browser saw a CORS error instead of the
   challenge, and could not start sign-in. `withMcpCors()` now adds the header
   and exposes `WWW-Authenticate` on those responses.
3. **The inline script embedded values without HTML escaping.** The signed
   OAuth query was inserted with `JSON.stringify`, which does not escape `<`.
   The query happens to be URL-encoded on the way in, so the raw `<` was not
   reachable, but the consent page also embeds a **decoded** `scope`. The
   serialization now lives in `src/auth/script-json.ts` and escapes `<`, `>`,
   `&`, U+2028 and U+2029. Two tests cover it, and the sign-in page test proves a
   query containing `</script>` still round-trips as a string.
4. **The pages answered every HTTP method.** `/sign-in` and `/consent` now
   return `405 Method Not Allowed` with `Allow: GET` for anything but a GET, so a
   state-changing request can only go to Better Auth's own POST endpoints.

Also: the personal-company hook now logs the error's message instead of the
error object, which can carry the bound SQL parameters (the person's name and
email).

### CORS posture, and why a wildcard is safe here

`/mcp` sets `Access-Control-Allow-Origin: *` and passes
`allowedOriginHostnames: "*"` to the handler. That is deliberate:

- `/mcp` never reads a cookie. Its only authority is the bearer token, which a
  page cannot obtain without the user signing in and consenting, so a wildcard
  origin does not let another site borrow the user's session.
- The handler's **Host** check still runs (the workers.dev hostname), which is
  the DNS-rebinding defence.
- If a cookie-based session is ever put in front of `/mcp`, narrow both the
  origin and the allowed hostnames. The comment in `src/index.ts` says so.

### Checked and left as is

- **Token validation.** `requireMcpAuth` verifies the signature against this
  Worker's own JWKS (no network call), then `iss`, `aud` (the `/mcp` URL),
  expiry, and requires `azp`. Nothing downstream trusts an unverified claim:
  `identityFromClaims` re-checks the types, and the role comes from D1 on every
  request. Tests cover a missing token, a tampered token, a token for another
  company, and a token with no company.
- **Redirect URIs.** Better Auth validates the client and an exact
  `redirect_uri` at the authorize endpoint and again at consent. Our pages never
  take a redirect URI from the page body: they post the signed `oauth_query`
  back, and the signature covers every parameter. `/consent` shows the client
  host and the redirect host as text, so a user can check where the answer goes.
- **Secret handling.** `BETTER_AUTH_SECRET` comes from `.dev.vars` locally
  (git-ignored, confirmed with `git check-ignore`) and from `wrangler secret` in
  production; it is never in the repo, a URL or a response. `authInfo.token` is
  the token's `jti`, not the bearer string, so it is safe to log. The pages send
  no secrets and set `cache-control: no-store`, a strict CSP, `frame-ancestors
  'none'` and `referrer-policy: no-referrer`.
- **The CIMD fetcher** (`src/auth/cimd-transport.ts`) already refused every
  redirect and let 304 through; `test/cimd-transport.test.ts` now pins that with
  a test for 301, 302, 303, 307 and 308, one for 304, one proving the caller's
  conditional headers arrive and `redirect: "manual"` cannot be overridden,
  one for a normal 200, and one each for plain HTTP and credentials in the URL.
  Workers' own egress rules (no loopback, link-local or private addresses
  without a VPC binding) are the SSRF backstop; this Worker has no VPC binding.

### Deliberately deferred

- **Rate limiting** on sign-in, registration and consent. It is a real gap for a
  production server, and it is step 16's subject; this step is about the flow.
- **Email verification** is off so the bootcamp needs no email provider.
  Anyone can create an account, and every account gets only its own company.
- **A CSP nonce** instead of `script-src 'unsafe-inline'`. Step 9 replaces these
  pages with MCP Apps widgets, so the inline-script risk is being designed out
  rather than tuned here.
- **An allowlist for Dynamic Client Registration.** DCR stays open as the
  spec's fallback; consent is what stops an unknown client from acting, and the
  page shows its host.

## Still to do in this step

- The screenshots (`claude.png`, `chatgpt.png`) of each client showing a tool
  result, and the milestone defence recording.
- Practice questions: answer them in this file first, then mark them.
- Reflection: fill it in before committing.

## Practice

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A

## Reflection

**What I learned:** A sign-in token tells the server who is calling, so each tool can use the user, company and role from that token instead of trusting an argument. Notes are kept apart by prefixing every KV key with the company and user ID.
**What was hard and how I got past it:** ChatGPT said "The MCP server denied access" until I changed Authentication from No authentication to OAuth, and it answered "Who am I" by itself until I enabled the connector in the chat and named the tool.
**What I will learn next on my own:** Relational databases with Neon Postgres in step 5, so business data lives in real tables instead of KV.

