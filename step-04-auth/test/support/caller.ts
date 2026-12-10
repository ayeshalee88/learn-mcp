import { env } from "cloudflare:workers";
import schema from "../../migrations/0001_auth.sql?raw";
import { handleVerifiedMcpRequest } from "../../src/index";

/**
 * Fake verified tokens for tests.
 *
 * These are the claims Better Auth would have checked a signature for. The rest
 * of the request path is real: the company and the role are looked up in D1 on
 * every call, so a test that changes the membership row sees the change.
 *
 * Two callers sign in here: the primary one, and a second one in a different
 * company, for the cross-tenant test.
 */
export const TEST_CLAIMS = {
  sub: "user_test_0001",
  org_id: "org_test_0001",
  jti: "test-token-0001",
  exp: 4_102_444_800, // 2100-01-01, so an expiry check in a test never bites
  client_id: "test-client",
  scope: "openid profile email offline_access",
};

export const OTHER_CLAIMS = {
  sub: "user_test_0002",
  org_id: "org_test_0002",
  jti: "test-token-0002",
  exp: 4_102_444_800,
  client_id: "test-client",
  scope: "openid profile email offline_access",
};

/** A colleague in the primary company, with no admin rights. */
const COLLEAGUE_ID = "user_test_0003";

const USER_ID = TEST_CLAIMS.sub;
const ORG_ID = TEST_CLAIMS.org_id;

async function insertCallers(role: string): Promise<void> {
  const now = new Date().toISOString();

  // The real migration, not a copy of it: if the schema drifts, the tests use
  // the same tables the Worker does.
  await env.AUTH_DB.exec(schema);

  await env.AUTH_DB.batch([
    // The primary caller.
    env.AUTH_DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(USER_ID, "Test User", "test@example.com", 0, now, now),
    env.AUTH_DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(ORG_ID, "Test Company", "test-company", now),
    env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("member_test_0001", ORG_ID, USER_ID, role, now),

    // A colleague in the same company, so a roster has more than one row and
    // a non-admin exists to be refused.
    env.AUTH_DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(COLLEAGUE_ID, "Colleague", "colleague@example.com", 0, now, now),
    env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("member_test_0003", ORG_ID, COLLEAGUE_ID, "member", now),

    // A second tenant, for the isolation tests.
    env.AUTH_DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(OTHER_CLAIMS.sub, "Other User", "other@example.com", 0, now, now),
    env.AUTH_DB.prepare(
      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
    ).bind(OTHER_CLAIMS.org_id, "Other Company", "other-company", now),
    env.AUTH_DB.prepare(
      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
    ).bind("member_test_0002", OTHER_CLAIMS.org_id, OTHER_CLAIMS.sub, "admin", now),
  ]);
}

let prepared: Promise<void> | undefined;

/**
 * Gives this test file its own auth schema and three signed-in people.
 *
 * Each test file gets an isolated D1 copy, so the real migration is applied
 * there once, then the same users and companies every test signs in as. Safe to
 * call from more than one `beforeAll` in a file: it runs once.
 */
export function prepareCaller(role = "admin"): Promise<void> {
  prepared ??= insertCallers(role);
  return prepared;
}

/**
 * Sends a request down the real /mcp path as the primary caller, with the token
 * already verified.
 *
 * Only the token check is skipped; the membership lookup, the tools and the
 * notes store are the production ones. The 401 path is tested separately,
 * through the Worker's own `fetch`.
 */
export function fetchAsCaller(request: Request): Promise<Response> {
  return handleVerifiedMcpRequest(request, TEST_CLAIMS);
}

/** The same path, as a user in a different company. */
export function fetchAsOtherCaller(request: Request): Promise<Response> {
  return handleVerifiedMcpRequest(request, OTHER_CLAIMS);
}

/** Changes the caller's role, so a test can prove it is re-read per request. */
export async function setCallerRole(role: string): Promise<void> {
  await env.AUTH_DB.prepare(
    "UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?",
  )
    .bind(role, USER_ID, ORG_ID)
    .run();
}

/** Removes the caller's membership, as an admin removing them would. */
export async function removeCaller(): Promise<void> {
  await env.AUTH_DB.prepare(
    "DELETE FROM member WHERE userId = ? AND organizationId = ?",
  )
    .bind(USER_ID, ORG_ID)
    .run();
}
