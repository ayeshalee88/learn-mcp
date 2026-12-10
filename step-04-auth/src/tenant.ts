import { env } from "cloudflare:workers";
import type { AuthInfo } from "@modelcontextprotocol/server";

/**
 * Who is calling, resolved once per request.
 *
 * Two facts come from the access token: the user and the company they chose
 * when they connected. The third, their role, does not: it is re-read from the
 * membership table on every request, so a demotion or a removal takes effect on
 * the caller's next call rather than whenever their token happens to expire.
 *
 * Nothing here trusts a tool argument. A tool can never name a company or a
 * user, which is what stops one caller from asking for another's data by
 * passing an ID the model made up.
 */

export type Caller = {
  userId: string;
  orgId: string;
  role: string;
};

/**
 * The claims this server reads out of a verified access token.
 *
 * Every field is `unknown` on purpose: the token is a JWT whose payload is
 * JSON, so a claim is only a string after it has been checked. `sub` and
 * `org_id` are the only two required, and `org_id` is the custom claim that
 * `customAccessTokenClaims` adds in `src/auth.ts`.
 */
export type AccessTokenClaims = {
  sub?: unknown;
  org_id?: unknown;
  jti?: unknown;
  exp?: unknown;
  client_id?: unknown;
  scope?: unknown;
};

export type Identity = {
  userId: string;
  orgId: string;
};

/**
 * The KV prefix that holds one caller's notes.
 *
 * Every key starts with the company and then the user, so one KV namespace can
 * hold every company's notes and a list of `org:A:user:X:note:` can never see
 * a key under `org:A:user:Y:` or `org:B:`. The prefix is built from the
 * verified caller, never from a tool argument, which is what makes the prefix
 * the security boundary rather than a naming convention.
 *
 * A caller who learns another caller's note ID is therefore not a problem: the
 * lookup runs under their own prefix, where that key does not exist, so the
 * answer is "no such note" and never someone else's text.
 */
export function notePrefix({ orgId, userId }: Identity): string {
  return `org:${orgId}:user:${userId}:note:`;
}

/**
 * A company roster is small (a distributor's staff, not its customers), and the
 * tool that returns one is paginated by nothing, so it is capped here rather
 * than left to grow with the company.
 */
export const MAX_LISTED_MEMBERS = 200;

export type CompanyMember = {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: string;
};

/**
 * Reads the members of one company, for the admin-only roster tool.
 *
 * Scoped by `orgId` alone because the caller has already been proved to be an
 * admin of that company; the role check is not repeated here, since this is a
 * read and the tool is the place that decides who may call it. `LIMIT` keeps a
 * large company from turning one tool call into an unbounded response.
 */
export async function listMembers(orgId: string): Promise<CompanyMember[]> {
  const { results } = await env.AUTH_DB.prepare(
    `SELECT m.userId AS userId, u.name AS name, u.email AS email,
            m.role AS role, m.createdAt AS joinedAt
       FROM member m
       JOIN "user" u ON u.id = m.userId
      WHERE m.organizationId = ?
      ORDER BY m.createdAt, m.userId
      LIMIT ?`,
  )
    .bind(orgId, MAX_LISTED_MEMBERS)
    .all<CompanyMember>();

  return results;
}

/**
 * Turns verified claims into the pair this server will scope everything by.
 *
 * A token without both a subject and a company cannot scope anything, so it is
 * refused rather than treated as "some company".
 */
export function identityFromClaims(
  claims: AccessTokenClaims,
): Identity | null {
  const userId = claims.sub;
  const orgId = claims.org_id;

  if (typeof userId !== "string" || userId === "") return null;
  if (typeof orgId !== "string" || orgId === "") return null;

  return { userId, orgId };
}

/**
 * Reads the caller's current role from the membership table.
 *
 * `null` means the person is not (or no longer) a member of that company: the
 * token is valid but its authority is gone, which the caller turns into a 403.
 * The query is tenant-scoped by both columns, so a membership in a different
 * company never answers for this one.
 */
export async function findMembership(
  identity: Identity,
): Promise<Caller | null> {
  const row = await env.AUTH_DB.prepare(
    "SELECT role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1",
  )
    .bind(identity.userId, identity.orgId)
    .first<{ role: string }>();

  if (row === null) return null;

  return { ...identity, role: row.role };
}

/**
 * Reads the caller back out of the MCP request context.
 *
 * The request pipeline puts it in `authInfo.extra` after verification; the
 * server factory receives that `authInfo` and hands it to the tools. The check
 * is repeated here because `extra` is `Record<string, unknown>`: this is the
 * boundary where an untyped bag becomes the value tools rely on.
 */
export function callerOf(authInfo: AuthInfo | undefined): Caller | null {
  const extra = authInfo?.extra;
  if (extra === undefined) return null;

  const { userId, orgId, role } = extra;
  if (typeof userId !== "string" || userId === "") return null;
  if (typeof orgId !== "string" || orgId === "") return null;
  if (typeof role !== "string" || role === "") return null;

  return { userId, orgId, role };
}
