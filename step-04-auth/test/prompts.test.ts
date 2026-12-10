import { beforeAll, describe, expect, it } from "vitest";
import { fetchAsCaller, prepareCaller } from "./support/caller";

/**
 * Tests for the step 3 prompt: summarize_notes. Notes as resources are covered
 * in resources.test.ts, and the notes tools in notes.test.ts.
 */

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

interface PromptDescriptor {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

interface PromptResult {
  description?: string;
  messages: Array<{
    role: string;
    content: { type: string; text?: string };
  }>;
}

/** Every request on the 2026-07-28 spec carries this metadata. */
function requestMeta() {
  return {
    "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

async function post(
  method: string,
  params: Record<string, unknown>,
  mcpName?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  // prompts/get mirrors params.name in this header, the same way tools/call
  // mirrors the tool name and resources/read mirrors the URI.
  if (mcpName !== undefined) {
    headers["Mcp-Name"] = mcpName;
  }

  return fetchAsCaller(new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method,
      params: { ...params, _meta: requestMeta() },
    }),
  }));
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

async function rpc<T>(
  method: string,
  params: Record<string, unknown> = {},
  mcpName?: string,
): Promise<JsonRpcResponse<T>> {
  const response = await post(method, params, mcpName);
  expect(response.status).toBe(200);
  return readJsonRpc<T>(response);
}

async function readResult<T>(
  method: string,
  params: Record<string, unknown> = {},
  mcpName?: string,
): Promise<T> {
  const body = await rpc<T>(method, params, mcpName);
  expect(body.error).toBeUndefined();
  if (!body.result) {
    throw new Error(`No result for ${method}`);
  }
  return body.result;
}

async function getPrompt(
  args: Record<string, string> = {},
): Promise<PromptResult> {
  return readResult<PromptResult>(
    "prompts/get",
    { name: "summarize_notes", arguments: args },
    "summarize_notes",
  );
}

/** The single text block the prompt returns. */
function promptText(result: PromptResult): string {
  expect(result.messages).toHaveLength(1);
  const content = result.messages[0]!.content;
  expect(content.type).toBe("text");
  return content.text!;
}

beforeAll(() => prepareCaller());

describe("summarize_notes prompt", () => {
  it("is listed with one optional argument", async () => {
    const { prompts } = await readResult<{ prompts: PromptDescriptor[] }>(
      "prompts/list",
    );

    const prompt = prompts.find((entry) => entry.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.description).toBeTruthy();

    expect(prompt?.arguments).toHaveLength(1);
    expect(prompt?.arguments?.[0]).toMatchObject({
      name: "tag",
      required: false,
    });
  });

  it("returns one user message that sends the model to the notes tools", async () => {
    const text = promptText(await getPrompt());

    expect(text).toContain("Summarize the saved notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    // Without a tag there is no kind filter to apply.
    expect(text).not.toContain('kind is "');
  });

  it("narrows the summary to one kind when tag is given", async () => {
    const text = promptText(await getPrompt({ tag: "order" }));

    expect(text).toContain("Summarize the saved order notes");
    expect(text).toContain('kind is "order"');
  });

  it("refuses a tag that is not a note kind, with invalid params", async () => {
    const body = await rpc(
      "prompts/get",
      { name: "summarize_notes", arguments: { tag: "invoice" } },
      "summarize_notes",
    );

    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });
});
