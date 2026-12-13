import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  TEST_CLAIMS,
  fetchAsCaller,
  prepareCaller,
  setCallerRole,
} from "./support/caller";
import { handleVerifiedMcpRequest } from "../src/index";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

// `cf workers types` cannot see through a string entrypoint, so it types
// `exports.default` as optional (and possibly a WorkerEntrypoint class). The
// server's default export is a plain handler, and the test harness always
// compiles it, so narrow it once here instead of at every call.
const worker = exports.default as Fetcher | undefined;
if (worker === undefined) {
  throw new Error("The main Worker has no default export");
}

beforeAll(() => prepareCaller());

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

interface ToolResult<T> {
  content: { type: string; text: string }[];
  structuredContent?: T;
  isError?: boolean;
}

function mcpRequest(
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (toolName !== undefined) {
    headers["Mcp-Name"] = toolName;
  }

  return new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

/** The handler may answer with JSON or with a request-scoped SSE stream. */
async function readJsonRpc<T>(response: Response): Promise<JsonRpcResponse<T>> {
  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("text/event-stream")) {
    return (await response.json()) as JsonRpcResponse<T>;
  }

  const text = await response.text();
  const lastDataLine = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .at(-1);

  if (!lastDataLine) {
    throw new Error("SSE response did not contain a data line");
  }

  return JSON.parse(lastDataLine.slice("data:".length).trim()) as JsonRpcResponse<T>;
}

async function whoAmI(): Promise<ToolResult<{ userId: string; orgId: string; role: string }>> {
  const response = await fetchAsCaller(mcpRequest("tools/call", {
    name: "who_am_i",
    arguments: {},
  }, "who_am_i"));

  expect(response.status).toBe(200);

  const body = await readJsonRpc<ToolResult<{ userId: string; orgId: string; role: string }>>(response);
  expect(body.error).toBeUndefined();
  if (!body.result) throw new Error("who_am_i returned no result");

  return body.result;
}

describe("the unauthenticated door", () => {
  it("refuses /mcp without a token and points at the protected-resource metadata", async () => {
    const response = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/list",
        params: {},
      }),
    });

    expect(response.status).toBe(401);

    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge.toLowerCase()).toContain("bearer");
    // The metadata URL comes from the configured resource identifier, not from
    // the request's own Host header, so a caller cannot point the client at a
    // metadata document of its choosing. RFC 9728 allows the path-inserted form
    // for a resource that has a path.
    expect(challenge).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("refuses a token it did not issue", async () => {
    const response = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer not-a-real-token",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/list",
        params: {},
      }),
    });

    expect(response.status).toBe(401);
  });
});

describe("CORS on /mcp", () => {
  it("answers a browser preflight without a token", async () => {
    const response = await worker.fetch(MCP_URL, {
      method: "OPTIONS",
      headers: {
        Origin: "https://claude.ai",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, mcp-protocol-version",
      },
    });

    // A preflight carries no Authorization header, so it must never reach the
    // token gate; the MCP handler answers it and sets the CORS policy.
    expect(response.ok).toBe(true);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    expect(
      response.headers.get("access-control-allow-headers")?.toLowerCase(),
    ).toContain("authorization");
  });

  it("makes the 401 challenge readable from a browser, not just from curl", async () => {
    const response = await worker.fetch(MCP_URL, {
      method: "POST",
      headers: {
        Origin: "https://claude.ai",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/list",
        params: {},
      }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(
      response.headers.get("access-control-expose-headers")?.toLowerCase(),
    ).toContain("www-authenticate");
  });
});

describe("the sign-in and consent pages", () => {
  it("only render on GET; a state-changing request belongs on /api/auth", async () => {
    for (const path of ["/sign-in", "/consent"]) {
      const response = await worker.fetch(`https://example.com${path}`, {
        method: "POST",
      });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    }
  });
});

describe("the discovery documents", () => {
  it("publishes the protected resource and its authorization server", async () => {
    const response = await worker.fetch(
      "https://example.com/.well-known/oauth-protected-resource",
    );
    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      resource: string;
      authorization_servers: string[];
    };

    expect(metadata.resource).toContain("/mcp");
    expect(metadata.authorization_servers).toHaveLength(1);
    expect(metadata.authorization_servers[0]).toContain("/api/auth");
  });

  it("advertises Client ID Metadata Documents and the registration fallback", async () => {
    const response = await worker.fetch(
      "https://example.com/.well-known/oauth-authorization-server/api/auth",
    );
    expect(response.status).toBe(200);

    const metadata = (await response.json()) as {
      client_id_metadata_document_supported?: boolean;
      registration_endpoint?: string;
      code_challenge_methods_supported?: string[];
    };

    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toContain("/oauth2/register");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("the caller inside tool handlers", () => {
  it("gives a tool the user, the company from the token and the role from D1", async () => {
    const result = await whoAmI();

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      userId: TEST_CLAIMS.sub,
      orgId: TEST_CLAIMS.org_id,
      role: "admin",
    });
    expect(result.content[0]?.text).toContain(TEST_CLAIMS.org_id);
  });

  it("reads the role again on every request, so a demotion takes effect at once", async () => {
    await setCallerRole("member");

    try {
      const result = await whoAmI();
      expect(result.structuredContent?.role).toBe("member");
    } finally {
      await setCallerRole("admin");
    }
  });

  it("refuses a token whose company the user does not belong to", async () => {
    const response = await handleVerifiedMcpRequest(
      mcpRequest("tools/call", { name: "who_am_i", arguments: {} }, "who_am_i"),
      { ...TEST_CLAIMS, org_id: "org_someone_else" },
    );

    expect(response.status).toBe(403);

    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("access_denied");
  });

  it("refuses a token that names no company at all", async () => {
    const response = await handleVerifiedMcpRequest(
      mcpRequest("tools/call", { name: "who_am_i", arguments: {} }, "who_am_i"),
      { sub: TEST_CLAIMS.sub },
    );

    expect(response.status).toBe(403);
  });
});
