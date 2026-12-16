import { beforeAll, describe, expect, it } from "vitest";
import {
  OTHER_CLAIMS,
  fetchAsCaller,
  fetchAsOtherCaller,
  prepareCaller,
  setCallerRole,
} from "./support/caller";

/**
 * Two questions, both about authority rather than arguments:
 *
 * 1. Can one signed-in user reach another's notes? They must not, through a
 *    tool or through a resource.
 * 2. Can a member call an admin-only tool? They can name it, and that is why
 *    the check lives in the handler, not in the tool list.
 */

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";

type Fetcher = (request: Request) => Promise<Response>;

interface JsonRpcResponse<T> {
  jsonrpc: "2.0";
  id: string;
  result?: T;
  error?: { code: number; message: string };
}

interface ToolResult<T = Record<string, unknown>> {
  content: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}

interface Note {
  id: string;
  text: string;
  kind: string;
  createdAt: string;
}

beforeAll(() => prepareCaller());

function requestAs(
  fetcher: Fetcher,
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

  if (mcpName !== undefined) {
    headers["Mcp-Name"] = mcpName;
  }

  return fetcher(
    new Request(MCP_URL, {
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
            "io.modelcontextprotocol/clientInfo": {
              name: "vitest",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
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

async function callToolAs<T = Record<string, unknown>>(
  fetcher: Fetcher,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult<T>> {
  const response = await requestAs(
    fetcher,
    "tools/call",
    { name, arguments: args },
    name,
  );

  expect(response.status).toBe(200);

  const body = await readJsonRpc<ToolResult<T>>(response);
  expect(body.error).toBeUndefined();
  if (!body.result) {
    throw new Error(`No result for ${name}`);
  }

  return body.result;
}

async function createNoteAs(fetcher: Fetcher, text: string): Promise<Note> {
  const result = await callToolAs<{ note: Note }>(fetcher, "create_note", { text });
  expect(result.isError).toBeUndefined();
  if (!result.structuredContent) {
    throw new Error("create_note returned no structured content");
  }
  return result.structuredContent.note;
}

describe("notes belong to one person", () => {
  it("does not let another user read a note by its ID", async () => {
    const text = "Private: Karachi Foods will not go below 8 percent.";
    const note = await createNoteAs(fetchAsCaller, text);

    const result = await callToolAs<Note>(fetchAsOtherCaller, "get_note", {
      id: note.id,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("No note with ID");
    // The refusal must not echo the note, which is the whole point.
    expect(result.content[0]?.text).not.toContain("Karachi Foods");
  });

  it("does not let another user delete a note", async () => {
    const note = await createNoteAs(fetchAsCaller, "Keep this one.");

    const result = await callToolAs(fetchAsOtherCaller, "delete_note", {
      id: note.id,
    });
    expect(result.isError).toBe(true);

    // Still readable by its owner, so nothing was deleted.
    const stillThere = await callToolAs<{ note: Note }>(fetchAsCaller, "get_note", {
      id: note.id,
    });
    expect(stillThere.isError).toBeUndefined();
    expect(stillThere.structuredContent?.note.text).toBe("Keep this one.");
  });

  it("lists only the caller's own notes", async () => {
    const mine = await createNoteAs(fetchAsCaller, "Mine, for the list test.");

    const theirs = await callToolAs<{ notes: Array<{ id: string }> }>(
      fetchAsOtherCaller,
      "list_notes",
      {},
    );
    expect(theirs.isError).toBeUndefined();
    expect(theirs.structuredContent?.notes.map((note) => note.id)).not.toContain(
      mine.id,
    );

    const ours = await callToolAs<{ notes: Array<{ id: string }> }>(
      fetchAsCaller,
      "list_notes",
      {},
    );
    expect(ours.structuredContent?.notes.map((note) => note.id)).toContain(mine.id);
  });

  it("does not serve another user's note as a resource", async () => {
    const note = await createNoteAs(fetchAsCaller, "Not for the other tenant.");
    const uri = `note://${note.id}`;

    const body = await readJsonRpc(
      await requestAs(fetchAsOtherCaller, "resources/read", { uri }, uri),
    );

    // A note outside your prefix is a note that does not exist: the spec wants
    // a JSON-RPC error, not an empty contents array.
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(-32602);
  });

  it("keeps another company's notes off the resource list", async () => {
    const note = await createNoteAs(fetchAsCaller, "Only in company one.");

    const body = await readJsonRpc<{ resources: Array<{ uri: string }> }>(
      await requestAs(fetchAsOtherCaller, "resources/list", {}),
    );

    expect(body.error).toBeUndefined();
    expect(body.result?.resources.map((resource) => resource.uri)).not.toContain(
      `note://${note.id}`,
    );
  });
});

describe("the company roster is admin-only", () => {
  it("refuses a member with a 403-style error", async () => {
    await setCallerRole("member");

    try {
      const result = await callToolAs(fetchAsCaller, "list_company_members");

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("403");
      expect(result.structuredContent).toMatchObject({
        error: "forbidden",
        status: 403,
      });
      // The refusal must not leak the roster it was asked for.
      expect(result.content[0]?.text).not.toContain("colleague@example.com");
    } finally {
      await setCallerRole("admin");
    }
  });

  it("returns the caller's own company to an admin, and no one else", async () => {
    const result = await callToolAs<{
      members: Array<{ userId: string; role: string }>;
    }>(fetchAsCaller, "list_company_members");

    expect(result.isError).toBeUndefined();

    const members = result.structuredContent?.members ?? [];
    expect(members.map((member) => member.userId).sort()).toEqual([
      "user_test_0001",
      "user_test_0003",
    ]);
    expect(members.map((member) => member.userId)).not.toContain(OTHER_CLAIMS.sub);
    expect(members.find((member) => member.userId === "user_test_0001")?.role).toBe(
      "admin",
    );
  });
});
