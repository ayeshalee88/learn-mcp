import { beforeAll, describe, expect, it } from "vitest";
import { fetchAsCaller, prepareCaller } from "./support/caller";

/**
 * Tests for the step 3 primitives: notes as resources, and the list-changed
 * notification. The four notes tools keep their own suite in notes.test.ts.
 */

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

interface ContentBlock {
  type: string;
  text: string;
}

interface ToolResult<T> {
  content: ContentBlock[];
  structuredContent?: T;
  isError?: boolean;
}

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

interface Note {
  id: string;
  text: string;
  kind: string;
  createdAt: string;
}

interface ResourceDescriptor {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  annotations?: { audience?: string[]; lastModified?: string };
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
  toolName?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (toolName !== undefined) {
    headers["Mcp-Name"] = toolName;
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
async function readJsonRpc<T>(
  response: Response,
): Promise<JsonRpcResponse<T>> {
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
  toolName?: string,
): Promise<JsonRpcResponse<T>> {
  const response = await post(method, params, toolName);
  expect(response.status).toBe(200);
  return readJsonRpc<T>(response);
}

async function readResult<T>(
  method: string,
  params: Record<string, unknown> = {},
  toolName?: string,
): Promise<T> {
  const body = await rpc<T>(method, params, toolName);
  expect(body.error).toBeUndefined();
  if (!body.result) {
    throw new Error(`No result for ${method}`);
  }
  return body.result;
}

async function createNote(text: string, kind = "other"): Promise<Note> {
  const result = await readResult<ToolResult<{ note: Note }>>(
    "tools/call",
    { name: "create_note", arguments: { text, kind } },
    "create_note",
  );

  expect(result.isError).toBeUndefined();
  return result.structuredContent!.note;
}

beforeAll(() => prepareCaller());

describe("notes as resources", () => {
  it("advertises the note://{id} resource template", async () => {
    const { resourceTemplates } = await readResult<{
      resourceTemplates: Array<{
        uriTemplate: string;
        name: string;
        mimeType?: string;
      }>;
    }>("resources/templates/list");

    expect(resourceTemplates).toContainEqual(
      expect.objectContaining({
        uriTemplate: "note://{id}",
        mimeType: "text/plain",
      }),
    );
  });

  it("lists saved notes as resources, newest first", async () => {
    const first = await createNote("Resource note one.", "call");
    const second = await createNote("Resource note two.", "order");

    const { resources } = await readResult<{ resources: ResourceDescriptor[] }>(
      "resources/list",
    );

    const byUri = new Map(resources.map((resource) => [resource.uri, resource]));

    expect(byUri.get(`note://${first.id}`)).toMatchObject({
      name: first.id,
      title: "Resource note one.",
      mimeType: "text/plain",
    });
    expect(byUri.get(`note://${second.id}`)).toBeDefined();

    const timestamps = resources
      .map((resource) => resource.annotations?.lastModified)
      .filter((value): value is string => typeof value === "string");

    for (let index = 1; index < timestamps.length; index += 1) {
      expect(timestamps[index - 1]! >= timestamps[index]!).toBe(true);
    }
  });

  it("returns the note's exact text from resources/read", async () => {
    const text = "Remember the Faisalabad quote.\nAsk for two prices.";
    const note = await createNote(text, "follow_up");

    const { contents } = await readResult<{
      contents: Array<{ uri: string; mimeType?: string; text?: string }>;
    }>("resources/read", { uri: `note://${note.id}` }, `note://${note.id}`);

    expect(contents).toHaveLength(1);
    expect(contents[0]).toEqual({
      uri: `note://${note.id}`,
      mimeType: "text/plain",
      text,
    });
  });

  it("answers a missing note with invalid params, not empty contents", async () => {
    const uri = "note://note_000000000000";
    const body = await rpc("resources/read", { uri }, uri);

    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });

  it("answers a malformed note URI with invalid params", async () => {
    const uri = "note://not-a-note-id";
    const body = await rpc("resources/read", { uri }, uri);

    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });
});
