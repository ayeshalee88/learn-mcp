import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";
const CONCURRENT_CALLS = 20;

interface ToolResult {
  content: Array<{ type: string; text: string }>;
  structuredContent?: { greeting?: string };
  isError?: boolean;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string;
  result?: ToolResult;
  error?: { code: number; message: string };
}

/**
 * Sends one stateless tools/call request through the Worker's real /mcp entry
 * point. Every request carries its own protocol version and client metadata,
 * which is what the 2026-07-28 spec requires.
 */
async function callGreet(name: string): Promise<ToolResult> {
  const id = crypto.randomUUID();

  const response = await exports.default.fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": {
            name: "vitest",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  expect(response.status).toBe(200);

  const body = await readJsonRpcResponse(response);
  expect(body.id).toBe(id);
  expect(body.error).toBeUndefined();

  if (!body.result) {
    throw new Error(`No result for request ${id}`);
  }

  return body.result;
}

/** The handler may answer with JSON or with a request-scoped SSE stream. */
async function readJsonRpcResponse(
  response: Response,
): Promise<JsonRpcResponse> {
  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("text/event-stream")) {
    return (await response.json()) as JsonRpcResponse;
  }

  const text = await response.text();
  const lastDataLine = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .at(-1);

  if (!lastDataLine) {
    throw new Error("SSE response did not contain a data line");
  }

  return JSON.parse(lastDataLine.slice("data:".length).trim()) as JsonRpcResponse;
}

describe("greet tool", () => {
  it("gives each of 20 concurrent callers its own name", async () => {
    const names = Array.from(
      { length: CONCURRENT_CALLS },
      (_, index) => `Person ${index + 1}`,
    );

    const results = await Promise.all(names.map((name) => callGreet(name)));

    results.forEach((result, index) => {
      const expected = `Hello, ${names[index]}! Welcome from Stockroom's sales assistant.`;

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent?.greeting).toBe(expected);
      expect(result.content[0]?.text).toBe(expected);
    });
  });
});
