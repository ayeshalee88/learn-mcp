import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { notePrefix } from "../src/tenant";
import { TEST_CLAIMS, fetchAsCaller, prepareCaller } from "./support/caller";

const MCP_URL = "https://example.com/mcp";
const PROTOCOL_VERSION = "2026-07-28";
const CONCURRENT_CALLS = 20;

/** The sales tools need the business database; the notes tests do not. */
const databaseUrl = env.HYPERDRIVE.connectionString;
const databaseConfigured =
  typeof databaseUrl === "string" &&
  databaseUrl.startsWith("postgres") &&
  !databaseUrl.includes("replace-me") &&
  !databaseUrl.includes("ep-xxx");

/**
 * Where the primary test caller's notes live. A test that writes to KV directly
 * (to simulate a note saved by an earlier version) must use the same prefix the
 * tools use, so it takes it from the helper rather than retyping the format.
 */
const CALLER_PREFIX = notePrefix({
  orgId: TEST_CLAIMS.org_id,
  userId: TEST_CLAIMS.sub,
});

interface ContentBlock {
  type: string;
  text: string;
}

interface ToolResult<T> {
  content: ContentBlock[];
  structuredContent?: T;
  isError?: boolean;
}

interface ToolDescriptor {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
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

interface NoteSummary {
  id: string;
  kind: string;
  createdAt: string;
  preview: string;
}

/**
 * Sends one stateless request through the Worker's real /mcp entry point.
 * Every request carries its own protocol version and client metadata, which
 * is what the 2026-07-28 spec requires.
 */
async function request<T>(
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
): Promise<T> {
  const id = crypto.randomUUID();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };

  if (toolName !== undefined) {
    headers["Mcp-Name"] = toolName;
  }

  const response = await fetchAsCaller(new Request(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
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
  }));

  expect(response.status).toBe(200);

  const body = await readJsonRpcResponse<T>(response);
  expect(body.id).toBe(id);
  expect(body.error).toBeUndefined();

  if (!body.result) {
    throw new Error(`No result for request ${id}`);
  }

  return body.result;
}

function callTool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolResult<T>> {
  return request<ToolResult<T>>("tools/call", { name, arguments: args }, name);
}

function listTools(): Promise<{ tools: ToolDescriptor[] }> {
  return request<{ tools: ToolDescriptor[] }>("tools/list", {});
}

/** The handler may answer with JSON or with a request-scoped SSE stream. */
async function readJsonRpcResponse<T>(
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

async function createNote(
  text: string,
  kind?: string,
): Promise<Note> {
  const result = await callTool<{ note: Note }>(
    "create_note",
    kind === undefined ? { text } : { text, kind },
  );

  expect(result.isError).toBeUndefined();
  expect(result.structuredContent?.note).toBeDefined();

  return result.structuredContent!.note;
}

// Every tool needs a signed-in caller, so this file signs one in before it runs
// a single request. The caller's company and role live in the test's own D1.
beforeAll(() => prepareCaller());

describe("the server's tools", () => {
  it("exposes every tool with accurate annotations", async () => {
    const { tools } = await listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_note",
      "create_order",
      "delete_note",
      "describe_schema",
      "get_note",
      "get_sales_summary",
      "list_company_members",
      "list_notes",
      "list_orders",
      "who_am_i",
    ]);

    for (const name of [
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "get_sales_summary",
      "list_orders",
      "list_notes",
      "get_note",
      "who_am_i",
      "list_company_members",
    ]) {
      const tool = byName.get(name);
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.annotations?.openWorldHint).toBe(false);
    }

    // The sales tools are also idempotent: asking twice changes nothing.
    for (const name of [
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "get_sales_summary",
      "list_orders",
    ]) {
      expect(byName.get(name)?.annotations?.idempotentHint).toBe(true);
    }

    // The business question tool takes a name and a limit, never SQL: the
    // input schema is the proof the model cannot send a statement.
    const questionInput = byName.get("answer_business_question")?.inputSchema as
      | { properties?: Record<string, { enum?: unknown[] }> }
      | undefined;
    expect(Object.keys(questionInput?.properties ?? {}).sort()).toEqual([
      "customerEmail",
      "limit",
      "productName",
      "question",
    ]);
    expect(questionInput?.properties?.question?.enum).toHaveLength(10);

    const ordersInput = byName.get("list_orders")?.inputSchema as
      | { properties?: Record<string, { enum?: unknown[] }> }
      | undefined;
    expect(Object.keys(ordersInput?.properties ?? {}).sort()).toEqual([
      "cursor",
      "customerEmail",
      "from",
      "limit",
      "productName",
      "to",
    ]);

    const summaryInput = byName.get("get_sales_summary")?.inputSchema as
      | { properties?: Record<string, { enum?: unknown[] }> }
      | undefined;
    expect(Object.keys(summaryInput?.properties ?? {}).sort()).toEqual([
      "groupBy",
      "limit",
    ]);
    expect(summaryInput?.properties?.groupBy?.enum).toEqual([
      "month",
      "product",
      "customer",
    ]);

    const createOrderInput = byName.get("create_order")?.inputSchema as
      | { properties?: Record<string, unknown> }
      | undefined;
    expect(Object.keys(createOrderInput?.properties ?? {}).sort()).toEqual([
      "customerEmail",
      "items",
      "orderDate",
    ]);

    expect(byName.get("create_order")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });

    expect(byName.get("create_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.get("delete_note")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });

    for (const tool of tools) {
      expect(tool.title?.length ?? 0).toBeGreaterThan(0);
      expect(tool.description?.length ?? 0).toBeGreaterThan(40);
      expect(tool.outputSchema).toBeDefined();
    }
  });

  it.skipIf(!databaseConfigured)(
    "answers the sales tools through /mcp for the caller's own company",
    async () => {
      // Neon's pooled endpoint can drop an idle socket, which the tool turns
      // into a recoverable error; on this short-lived-connection design a retry
      // succeeds. Step 6's Hyperdrive is what removes the cost in production.
      const once = async <T>(run: () => Promise<ToolResult<T>>) => {
        const first = await run();
        return first.isError ? run() : first;
      };

      const schema = await once(() =>
        callTool<{ tables: Array<{ schema: string; table: string }> }>(
          "describe_schema",
        ),
      );
      expect(schema.isError, schema.content[0]?.text).toBeUndefined();
      expect(schema.structuredContent?.tables).toHaveLength(6);

      // The test caller's company has no sales rows: `stockroom-demo` holds the
      // samples, and no signed-in user resolves to it. An empty answer proves
      // the tools read the caller's company and not the demo one.
      const answer = await once(() =>
        callTool<{ columns: string[]; rows: unknown[] }>(
          "answer_business_question",
          { question: "monthly_revenue" },
        ),
      );
      expect(answer.isError, answer.content[0]?.text).toBeUndefined();
      expect(answer.structuredContent?.columns).toEqual([
        "month",
        "orders",
        "revenue",
      ]);
      expect(answer.structuredContent?.rows).toEqual([]);

      const comparison = await once(() =>
        callTool<{ hasSheetRows: boolean; anomalies: Array<{ kind: string }> }>(
          "compare_designs",
          { question: "sales_by_city" },
        ),
      );
      expect(comparison.isError, comparison.content[0]?.text).toBeUndefined();
      expect(comparison.structuredContent?.hasSheetRows).toBe(false);
      expect(comparison.structuredContent?.anomalies[0]?.kind).toBe(
        "company_has_no_orders",
      );

      const orders = await once(() =>
        callTool<{ orders: unknown[]; truncated: boolean }>("list_orders", {}),
      );
      expect(orders.isError, orders.content[0]?.text).toBeUndefined();
      expect(orders.structuredContent?.orders).toEqual([]);
      expect(orders.structuredContent?.truncated).toBe(false);

      const summary = await once(() =>
        callTool<{ groupBy: string; rows: unknown[]; truncated: boolean }>(
          "get_sales_summary",
          { groupBy: "month" },
        ),
      );
      expect(summary.isError, summary.content[0]?.text).toBeUndefined();
      expect(summary.structuredContent?.groupBy).toBe("month");
      expect(summary.structuredContent?.rows).toEqual([]);
      expect(summary.structuredContent?.truncated).toBe(false);

      const create = await callTool("create_order", {
        customerEmail: "buyer@example.com",
        items: [{ productName: "Wireless Mouse", quantity: 1 }],
      });
      expect(create.isError).toBe(true);
      expect(create.content[0]?.text).toContain("No customer with email");
    },
    90_000,
  );

  it("refuses an invalid orders cursor or date range before querying", async () => {
    const badCursor = await callTool("list_orders", { cursor: "not-a-cursor" });
    expect(badCursor.isError).toBe(true);
    expect(badCursor.content[0]?.text).toContain("cursor");

    const badRange = await callTool("list_orders", {
      from: "2026-02-01",
      to: "2026-01-01",
    });
    expect(badRange.isError).toBe(true);
    expect(badRange.content[0]?.text).toContain("from");
  });

  it("creates a note and returns an ID the client can use", async () => {
    const text =
      "Called Ali at Karachi Foods; wants a price list on Friday.";
    const result = await callTool<{ note: Note }>("create_note", {
      text,
      kind: "call",
    });

    expect(result.isError).toBeUndefined();
    const note = result.structuredContent!.note;

    expect(note.id).toMatch(/^note_[0-9a-f]{12}$/);
    expect(note.text).toBe(text);
    expect(note.kind).toBe("call");
    expect(Number.isNaN(Date.parse(note.createdAt))).toBe(false);
    expect(result.content[0]?.text).toContain(note.id);
  });

  it("defaults the note kind to other", async () => {
    const note = await createNote("Remember to ring the Lahore warehouse.");
    expect(note.kind).toBe("other");
  });

  it("gets a note by ID", async () => {
    const created = await createNote(
      "Met Sara at Multan Retail; asked for a January quote.",
      "meeting",
    );

    const result = await callTool<{ note: Note }>("get_note", {
      id: created.id,
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent?.note).toEqual(created);
  });

  it("returns a recoverable error for an unknown ID", async () => {
    const result = await callTool("get_note", { id: "note_000000000000" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("list_notes");
  });

  it("tells the model how to fix missing or blank text", async () => {
    const missing = await callTool("create_note", {});
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("text is required");

    const blank = await callTool("create_note", { text: "   " });
    expect(blank.isError).toBe(true);
    expect(blank.content[0]?.text).toContain("text cannot be empty");
  });

  it("names the valid kinds when kind is wrong", async () => {
    const result = await callTool("create_note", {
      text: "A note",
      kind: "phone",
    });

    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("kind must be one of");
    for (const kind of ["call", "meeting", "order", "follow_up", "other"]) {
      expect(text).toContain(kind);
    }
  });

  it("rejects a malformed ID with the expected shape", async () => {
    for (const id of ["abc", "note_123", "note_ZZZZZZZZZZZZ"]) {
      const result = await callTool("get_note", { id });

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("note_1a2b3c4d5e6f");
    }
  });

  it("requires an ID for the tools that read one note", async () => {
    for (const name of ["get_note", "delete_note"]) {
      const result = await callTool(name, {});

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("id is required");
    }
  });

  it("rejects a limit outside 1 to 50", async () => {
    for (const limit of [0, 51, 2.5]) {
      const result = await callTool("list_notes", { limit });

      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("limit");
    }
  });

  it("rejects text longer than 2000 characters", async () => {
    const result = await callTool("create_note", { text: "x".repeat(2001) });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("2000");
  });

  it("trims surrounding whitespace from text", async () => {
    const note = await createNote("   Trim me.   ", "other");
    expect(note.text).toBe("Trim me.");
  });

  it("rejects a cursor this server did not issue", async () => {
    const result = await callTool("list_notes", { cursor: "bogus" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("without a cursor");
  });

  it("says nothing was deleted when the note is already gone", async () => {
    const created = await createNote("Delete me twice.", "other");
    await callTool("delete_note", { id: created.id });

    const second = await callTool("delete_note", { id: created.id });

    expect(second.isError).toBe(true);
    expect(second.content[0]?.text).toContain("nothing was deleted");
    expect(second.content[0]?.text).toContain("list_notes");
  });

  it("deletes a note and then reports it missing", async () => {
    const created = await createNote("Temporary note to delete.", "other");

    const deleted = await callTool<{ deleted: NoteSummary }>("delete_note", {
      id: created.id,
    });

    expect(deleted.isError).toBeUndefined();
    expect(deleted.structuredContent?.deleted.id).toBe(created.id);

    const fetched = await callTool("get_note", { id: created.id });
    expect(fetched.isError).toBe(true);
  });

  it("lists notes with previews, a page order and a cursor for the next page", async () => {
    const longText = "Order ".repeat(80);
    const longNote = await createNote(longText, "order");
    await createNote("Follow up with Karachi Foods on Monday.", "follow_up");
    await createNote("Call the Faisalabad distributor.", "call");

    const first = await callTool<{
      notes: NoteSummary[];
      nextCursor?: string;
      truncated: boolean;
    }>("list_notes", { limit: 2 });

    expect(first.isError).toBeUndefined();
    const page = first.structuredContent!;
    expect(page.notes).toHaveLength(2);
    expect(page.truncated).toBe(true);
    expect(typeof page.nextCursor).toBe("string");

    for (let index = 1; index < page.notes.length; index += 1) {
      expect(
        page.notes[index - 1]!.createdAt >= page.notes[index]!.createdAt,
      ).toBe(true);
    }

    const second = await callTool<{
      notes: NoteSummary[];
      nextCursor?: string;
      truncated: boolean;
    }>("list_notes", { limit: 2, cursor: page.nextCursor });

    expect(second.isError).toBeUndefined();
    expect(second.structuredContent!.notes.length).toBeGreaterThanOrEqual(1);

    const all = await callTool<{
      notes: NoteSummary[];
      nextCursor?: string;
      truncated: boolean;
    }>("list_notes", { limit: 50 });

    const summary = all.structuredContent!.notes.find(
      (note) => note.id === longNote.id,
    );
    expect(summary).toBeDefined();
    expect(summary!.preview).not.toBe(longText);
    expect(summary!.preview.length).toBeLessThanOrEqual(120);
    expect(summary!.preview.endsWith("…")).toBe(true);
  });

  it("puts each note's ID and preview in the text summary", async () => {
    const note = await createNote(
      "Call Ali about the Friday price list.",
      "call",
    );

    const result = await callTool<{ notes: NoteSummary[] }>("list_notes", {
      limit: 10,
    });

    const text = result.content[0]?.text ?? "";
    expect(text).toContain(note.id);
    expect(text).toContain("call");
    expect(text).toContain("Call Ali about the Friday price list.");
  });

  it("refuses a note it cannot read instead of deleting it", async () => {
    const key = `${CALLER_PREFIX}note_aaaaaaaabbbb`;
    await env.NOTES.put(key, JSON.stringify({ hello: "not a note" }));

    const fetched = await callTool("get_note", { id: "note_aaaaaaaabbbb" });
    expect(fetched.isError).toBe(true);
    expect(fetched.content[0]?.text).toContain("cannot read");

    const deleted = await callTool("delete_note", { id: "note_aaaaaaaabbbb" });
    expect(deleted.isError).toBe(true);
    expect(deleted.content[0]?.text).toContain("nothing was deleted");
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("still lists a note whose summary metadata is missing", async () => {
    const key = `${CALLER_PREFIX}note_ccccccccdddd`;
    await env.NOTES.put(
      key,
      JSON.stringify({
        id: "note_ccccccccdddd",
        text: "Saved before previews existed.",
        kind: "other",
        createdAt: "2026-12-06T00:00:00.000Z",
      }),
    );

    const listed = await callTool<{ notes: NoteSummary[] }>("list_notes", {
      limit: 50,
    });
    const summary = listed.structuredContent!.notes.find(
      (note) => note.id === "note_ccccccccdddd",
    );

    expect(summary).toBeDefined();
    expect(summary!.preview).toContain("summary unavailable");

    const opened = await callTool<{ note: Note }>("get_note", {
      id: "note_ccccccccdddd",
    });
    expect(opened.isError).toBeUndefined();
    expect(opened.structuredContent?.note.text).toBe(
      "Saved before previews existed.",
    );
  });

  it("gives each of 20 concurrent create calls its own note", async () => {
    const texts = Array.from(
      { length: CONCURRENT_CALLS },
      (_, index) => `Concurrent note ${index + 1}`,
    );

    const results = await Promise.all(
      texts.map((text) => callTool<{ note: Note }>("create_note", { text })),
    );

    results.forEach((result) => expect(result.isError).toBeUndefined());

    const notes = results.map((result) => result.structuredContent!.note);
    expect(new Set(notes.map((note) => note.id)).size).toBe(CONCURRENT_CALLS);

    const fetched = await callTool<{ note: Note }>("get_note", {
      id: notes[0]!.id,
    });
    expect(fetched.structuredContent?.note.text).toBe(texts[0]);
  });
});
