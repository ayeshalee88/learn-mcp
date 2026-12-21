import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type AuthInfo,
  type McpRequestContext,
  type Resource,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, auth, issuer, resource } from "./auth";
import { consentPage, errorPage, signInPage } from "./auth/pages";
import {
  callerOf,
  findMembership,
  identityFromClaims,
  listMembers,
  notePrefix,
  MAX_LISTED_MEMBERS,
  type AccessTokenClaims,
  type Caller,
  type CompanyMember,
} from "./tenant";
import {
  answerQuestion,
  compareDesigns,
  createOrder,
  decodeOrderCursor,
  describeSchema,
  getSalesSummary,
  isIsoDate,
  listOrders,
  MAX_ITEM_QUANTITY,
  MAX_ORDER_ITEMS,
  questionDescription,
  QUESTION_NAMES,
  SUMMARY_GROUPS,
  validateQuestionInput,
  type CreateOrderResult,
  type OrderPage,
  type QuestionInput,
  type ResultTable,
  type SalesSummary,
  type SummaryGroup,
} from "./sales";
import { z } from "zod";

/**
 * Notes live in Workers KV, not in this module.
 *
 * Cloudflare may run many copies of a Worker and replace any of them at any
 * time, so a note kept in a variable or a Map here would answer one call and
 * be missing from the next (or from the copy serving another region). KV is
 * shared by every copy, which is what lets a saved note be found later. KV is
 * eventually consistent: a new note can take up to a minute to appear in
 * other locations.
 *
 * Every key is scoped to the company and the user who wrote the note, so one
 * KV namespace holds every company's notes without one caller's list seeing
 * another's. The prefix is built from the verified caller in `src/tenant.ts`;
 * no tool takes an owner as an argument.
 */

const PREVIEW_LENGTH = 120;
const MAX_NOTE_TEXT = 2_000;
const MAX_LISTED_NOTES = 200;
const CURSOR_PREFIX = "v1.";

const NOTE_KINDS = ["call", "meeting", "order", "follow_up", "other"] as const;

const kindErrorMessage = `kind must be one of: ${NOTE_KINDS.join(", ")}.`;
const tagErrorMessage = `tag must be one of: ${NOTE_KINDS.join(", ")}.`;

const noteIdSchema = z
  .string({ error: "id is required: pass the note's ID." })
  .regex(
    /^note_[0-9a-f]{12}$/,
    "id must look like note_1a2b3c4d5e6f, as returned by create_note or list_notes.",
  )
  .describe("The note's ID, as returned by create_note or list_notes.");

const noteSchema = z.object({
  id: noteIdSchema,
  text: z.string(),
  kind: z.enum(NOTE_KINDS),
  createdAt: z.string(),
});

const noteSummarySchema = z.object({
  id: noteIdSchema,
  kind: z.enum(NOTE_KINDS),
  createdAt: z.string(),
  preview: z.string(),
});

const noteMetadataSchema = z.object({
  kind: z.enum(NOTE_KINDS),
  createdAt: z.string(),
  preview: z.string(),
});

type NoteMetadata = z.infer<typeof noteMetadataSchema>;
type Note = z.infer<typeof noteSchema>;
type NoteSummary = z.infer<typeof noteSummarySchema>;

type NoteLookup =
  | { outcome: "found"; note: Note }
  | { outcome: "missing" }
  | { outcome: "unreadable" }
  | { outcome: "store-error" };

function newNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `note_${hex}`;
}

function previewOf(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= PREVIEW_LENGTH
    ? oneLine
    : `${oneLine.slice(0, PREVIEW_LENGTH - 1)}…`;
}

/**
 * Reads and validates one note under one caller's prefix.
 *
 * Both read tools need the same four outcomes, so they map this result to their
 * own messages instead of duplicating the KV call and the schema check. The
 * prefix is the whole access check: a note belonging to someone else is simply
 * not under this key, so it reads as missing.
 */
async function lookupNote(prefix: string, id: string): Promise<NoteLookup> {
  let stored: unknown;
  try {
    stored = await env.NOTES.get(`${prefix}${id}`, "json");
  } catch {
    return { outcome: "store-error" };
  }

  if (stored === null) {
    return { outcome: "missing" };
  }

  const parsed = noteSchema.safeParse(stored);
  return parsed.success
    ? { outcome: "found", note: parsed.data }
    : { outcome: "unreadable" };
}

/** One line per note in the text summary, so a text-only host still sees it. */
function summaryLine(note: NoteSummary): string {
  const createdAt = note.createdAt === "" ? "date unknown" : note.createdAt;
  return `- ${note.id} (${note.kind}, ${createdAt}): ${note.preview}`;
}

/**
 * Lists one caller's notes as resources, for the template's `list` callback.
 *
 * The host, not the model, asks for resources, and it asks for the whole list
 * at once. The SDK flattens a template's list callback into `resources/list`
 * and drops any cursor, so this cannot page the way list_notes does. It
 * returns at most MAX_LISTED_NOTES, newest first; the list_notes tool is the
 * way to reach every note.
 */
async function listNoteResources(
  prefix: string,
): Promise<{ resources: Resource[] }> {
  const page = await env.NOTES.list({
    prefix,
    limit: MAX_LISTED_NOTES,
  });

  const entries: Array<{ createdAt: string; resource: Resource }> = page.keys.map(
    (key) => {
      const id = key.name.slice(prefix.length);
      const metadata = noteMetadataSchema.safeParse(key.metadata);
      const createdAt = metadata.success ? metadata.data.createdAt : "";

      const resource: Resource = {
        uri: `note://${id}`,
        name: id,
        mimeType: "text/plain",
      };

      if (metadata.success) {
        resource.title = metadata.data.preview;
        // "a order note" reads wrong, and this text is what a host shows in
        // its resource picker, so pick the article from the kind's first letter.
        const article = /^[aeiou]/.test(metadata.data.kind) ? "an" : "a";
        resource.description = `${article} ${metadata.data.kind} note, created ${metadata.data.createdAt}.`;
        resource.annotations = {
          audience: ["user", "assistant"],
          lastModified: metadata.data.createdAt,
        };
      } else {
        resource.description =
          "A saved note whose summary is unavailable; read it by URI.";
      }

      return { createdAt, resource };
    },
  );

  // KV lists by key, and note IDs are random, so sort the page newest first.
  entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { resources: entries.map((entry) => entry.resource) };
}

/**
 * KV's list cursor is opaque, so a model can invent or mangle one. Wrapping it
 * lets us tell "this is not a cursor we issued" apart from "the store is down",
 * and answer with something the model can act on.
 */
function encodeCursor(kvCursor: string): string {
  const base64 = btoa(kvCursor)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `${CURSOR_PREFIX}${base64}`;
}

function decodeCursor(cursor: string): string | null {
  if (!cursor.startsWith(CURSOR_PREFIX)) {
    return null;
  }

  const base64 = cursor
    .slice(CURSOR_PREFIX.length)
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);

  try {
    const decoded = atob(base64 + padding);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

const QUESTION_MENU = QUESTION_NAMES.map(
  (name) => `- ${name}: ${questionDescription(name)}`,
).join("\n");

/**
 * The arguments every business question takes.
 *
 * `question` is an enum, so the model can only choose a query this server
 * already wrote. `limit` caps the rows; the two name fields are required by
 * the two questions that ask about one customer or product.
 */
const businessQuestionSchema = z.object({
  question: z
    .enum(QUESTION_NAMES)
    .describe(
      `Which fixed question to answer:\n${QUESTION_MENU}\nPick the one that matches what the user asked.`,
    ),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit must be 50 or fewer.")
    .default(10)
    .describe(
      "How many rows to return for questions that list things, from 1 to 50. Defaults to 10.",
    ),
  customerEmail: z
    .string({ error: "customerEmail must be a customer's email address." })
    .trim()
    .min(3, "customerEmail is too short to be an email address.")
    .max(200, "customerEmail is too long to be an email address.")
    .optional()
    .describe(
      "The customer's email, as stored in the customers table. Required for customer_order_history; ignored by the other questions.",
    ),
  productName: z
    .string({ error: "productName must be a product's name." })
    .trim()
    .min(1, "productName cannot be empty.")
    .max(200, "productName is too long to be a product name.")
    .optional()
    .describe(
      "The product's exact name, matched without regard to case. Required for product_price_history; ignored by the other questions.",
    ),
});

const isoDateSchema = z
  .string({ error: "Dates must use YYYY-MM-DD format." })
  .refine(
    isIsoDate,
    "Use a real calendar date in YYYY-MM-DD format, for example 2026-01-31.",
  );

const listOrdersInputSchema = z.object({
  from: isoDateSchema
    .optional()
    .describe("Earliest order date to include, inclusive, as YYYY-MM-DD."),
  to: isoDateSchema
    .optional()
    .describe("Latest order date to include, inclusive, as YYYY-MM-DD."),
  customerEmail: z
    .string({ error: "customerEmail must be a customer's email address." })
    .trim()
    .min(3, "customerEmail is too short to be an email address.")
    .max(200, "customerEmail is too long to be an email address.")
    .optional()
    .describe(
      "Only orders placed by this customer, matched against their email without regard to case.",
    ),
  productName: z
    .string({ error: "productName must be a product's name." })
    .trim()
    .min(1, "productName cannot be empty.")
    .max(200, "productName is too long to be a product name.")
    .optional()
    .describe(
      "Only orders that contain this product, matched against its exact name without regard to case. An order's totals still cover all of its products.",
    ),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit must be 50 or fewer.")
    .default(20)
    .describe("How many orders to return per page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string({
      error: "cursor must be a string from an earlier list_orders result.",
    })
    .min(1, "cursor cannot be empty; omit it to get the first page.")
    .max(
      1024,
      "cursor is too long to be one this server issued; omit it to get the first page.",
    )
    .optional()
    .describe(
      "The nextCursor from an earlier list_orders result. Omit it to get the first page.",
    ),
});

const salesSummaryInputSchema = z.object({
  groupBy: z
    .enum(SUMMARY_GROUPS)
    .describe(
      "How to total the sales: month gives revenue and order count per month; product ranks products by revenue with category and units; customer ranks customers by revenue with city and order count.",
    ),
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int("limit must be a whole number from 1 to 50.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit must be 50 or fewer.")
    .default(10)
    .describe(
      "How many rows to return when grouping by product or customer, from 1 to 50. Defaults to 10. Grouping by month returns every month in the data, at most 12 rows.",
    ),
});

const customerEmailSchema = z
  .string({ error: "customerEmail must be a customer's email address." })
  .trim()
  .min(3, "customerEmail is too short to be an email address.")
  .max(200, "customerEmail is too long to be an email address.")
  .regex(
    /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
    "customerEmail must look like name@example.com.",
  );

const createOrderItemSchema = z.object({
  productName: z
    .string({ error: "Every item needs a productName." })
    .trim()
    .min(1, "productName cannot be empty.")
    .max(200, "productName is too long to be a product name.")
    .describe("The product's exact name, matched without regard to case."),
  quantity: z
    .number({ error: "quantity must be a whole number from 1 to 10000." })
    .int("quantity must be a whole number from 1 to 10000.")
    .min(1, "quantity must be at least 1.")
    .max(MAX_ITEM_QUANTITY, `quantity must be ${MAX_ITEM_QUANTITY} or fewer.`)
    .describe("How many units to order, from 1 to 10000."),
});

const createOrderInputSchema = z.object({
  customerEmail: customerEmailSchema.describe(
    "The email of an existing customer in the signed-in user's company.",
  ),
  orderDate: isoDateSchema
    .optional()
    .describe("The order's date as YYYY-MM-DD. Defaults to today in UTC."),
  items: z
    .array(createOrderItemSchema)
    .min(1, "items needs at least one product.")
    .max(
      MAX_ORDER_ITEMS,
      `items accepts at most ${MAX_ORDER_ITEMS} different products.`,
    )
    .refine(
      (items) => {
        const names = items.map((item) => item.productName.toLowerCase());
        return new Set(names).size === names.length;
      },
      "items must not list the same product twice; combine the quantities into one item.",
    )
    .describe(
      "The products to order, 1 to 50 different products. Do not list the same product twice; combine its quantities into one item.",
    ),
});

const resultTableSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), z.unknown())),
  truncated: z.boolean(),
});

/** One cell as the model should read it, with SQL NULL kept visible. */
function renderCell(value: unknown): string {
  if (value === null || value === undefined) return "null";
  return String(value);
}

/**
 * A small pipe-separated table for the text part of a result.
 *
 * The structured content carries the same rows for a host that renders them;
 * this text is what a text-only client shows, and what the model reads when it
 * summarises an answer.
 */
function tableToText(table: ResultTable): string {
  if (table.rows.length === 0) {
    return "(no rows)";
  }

  const lines = [table.columns.join(" | ")];
  for (const row of table.rows) {
    lines.push(table.columns.map((column) => renderCell(row[column])).join(" | "));
  }
  return lines.join("\n");
}

/**
 * Returns a tool error the model can read and act on.
 *
 * A tool failure goes back as a normal result with `isError: true`, not as a
 * thrown error. A throw becomes an opaque transport failure that the model
 * cannot learn from; this text reaches the model, which can fix its arguments
 * or tell the user what to do next.
 */
function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

/**
 * A refusal that is about authority, not arguments.
 *
 * Tool results have no HTTP status, so the 403 is stated in the text and in the
 * structured content: a host that renders the structured part can show it as a
 * permission error rather than as a validation mistake the model should retry.
 */
function forbiddenResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    structuredContent: { error: "forbidden" as const, status: 403, message },
    isError: true as const,
  };
}

const STORE_READ_FAILED =
  "The notes store could not be read. Try again in a moment.";
const STORE_WRITE_FAILED =
  "The note was not saved because the notes store could not be reached. Try again in a moment.";
const STORE_DELETE_FAILED =
  "The notes store could not be reached while deleting, so the note may still exist. Call list_notes to check before trying again.";
const STORE_DELETE_READ_FAILED =
  "The note was not deleted because the notes store could not be read. Try again in a moment.";
const CURSOR_INVALID =
  "That cursor is not one list_notes issued. Call list_notes without a cursor to start from the newest notes.";
const CURSOR_UNREADABLE =
  "The notes list could not be read with that cursor. Call list_notes without a cursor to start from the newest notes; if that also fails, try again in a moment.";
const ORDER_CURSOR_INVALID =
  "That cursor is not one list_orders issued. Call list_orders without a cursor to start from the newest orders.";

/**
 * Builds a fresh MCP server for one request.
 *
 * The handler calls this factory for every request, so nothing registered here
 * survives from one request to the next. The notes themselves are in KV, so
 * they do survive.
 *
 * The context carries the verified caller: `/mcp` checks the token, looks the
 * role up again in D1 and puts the result in `authInfo.extra` before this runs.
 * A tool reads that caller, never a company or user ID from its arguments.
 */
function createServer({ authInfo }: McpRequestContext) {
  const caller = callerOf(authInfo);

  // Unreachable through /mcp: the request is authenticated before a server is
  // built. It would mean another entry (a test, or stdio later) started a
  // server with no verified caller, and failing loudly beats answering tools
  // as nobody.
  if (caller === null) {
    throw new Error(
      "createServer needs a verified caller in authInfo.extra; /mcp adds one before it builds a server.",
    );
  }

  // Every KV call in this server goes through this prefix, so "whose notes" is
  // decided once, here, and the answer cannot vary between tools.
  const notesPrefix = notePrefix(caller);

  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.1.0",
  });

  server.registerTool(
    "who_am_i",
    {
      title: "Who am I",
      description:
        "Show the signed-in user's ID, the company they connected as, and their role there. Use it when the user asks who the server thinks they are, which company or workspace they are working in, or what rights they have. It takes no arguments.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        userId: z.string(),
        orgId: z.string(),
        role: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const structuredContent = {
        userId: caller.userId,
        orgId: caller.orgId,
        role: caller.role,
      };

      return {
        content: [
          {
            type: "text" as const,
            text:
              `You are ${caller.userId}, signed in to company ${caller.orgId} ` +
              `with the role ${caller.role}. Everything this server does for you ` +
              `is scoped to that company.`,
          },
        ],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        `List the people in the signed-in user's company with their role, for ` +
        `questions like 'who else is in my company' or 'who are the admins'. ` +
        `Admins only: any other role gets a 403 error, which is the answer to ` +
        `give the user rather than retrying. It takes no arguments and never ` +
        `returns another company's members. Returns at most ` +
        `${MAX_LISTED_MEMBERS} members.`,
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            userId: z.string(),
            name: z.string(),
            email: z.string(),
            role: z.string(),
            joinedAt: z.string(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      // The tool is registered for every caller on purpose: hiding a tool from a
      // member's list does not stop a script from calling it by name, so the
      // check that matters is here, on every call.
      if (caller.role !== "admin") {
        return forbiddenResult(
          `403 Forbidden: listing company members is an admin-only action. You are ` +
            `${caller.userId} in company ${caller.orgId} with the role ` +
            `${caller.role}, so this call was refused. Tell the user an admin has ` +
            `to do this, and use who_am_i if they want to confirm their role.`,
        );
      }

      let members: CompanyMember[];
      try {
        members = await listMembers(caller.orgId);
      } catch {
        return errorResult(
          "The sign-in database could not be read, so the member list is unavailable. Try again in a moment.",
        );
      }

      const text =
        members.length === 0
          ? "This company has no members on record."
          : `Company ${caller.orgId} has ${members.length} member(s):\n` +
            members
              .map(
                (member) =>
                  `- ${member.name} (${member.email}), ${member.role}, joined ${member.joinedAt}`,
              )
              .join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { members },
      };
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Describe how this server stores sales data: the five normalized tables in the sales schema (customers, categories, products, orders, order_items), each column's type and nullability, and the primary, foreign and unique keys, plus the flat staging sheet the data was imported from. Use it when the user asks how the data is structured, what a table or column means, why there are several tables instead of one, or which key joins two tables. It reads the live database catalog, so it reflects the migrations that ran. It takes no arguments and returns no business rows or company data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            schema: z.string(),
            table: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
                default: z.string().nullable(),
              }),
            ),
            constraints: z.array(z.string()),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      let tables;
      try {
        tables = await describeSchema(caller.orgId);
      } catch {
        return errorResult(
          "The business database could not be read, so the schema is unavailable. Try again in a moment.",
        );
      }

      const text =
        "Schema of this server's database. It is the same for every company; " +
        "the data tools read only the caller's company's rows.\n\n" +
        tables
          .map((table) => {
            const lines = [`${table.schema}.${table.table}`];
            for (const column of table.columns) {
              const parts = [`  ${column.name}: ${column.type}`];
              if (!column.nullable) parts.push("not null");
              if (column.default !== null) parts.push(`default ${column.default}`);
              lines.push(parts.join(" "));
            }
            lines.push(
              `  keys: ${table.constraints.length === 0 ? "none" : table.constraints.join("; ")}`,
            );
            return lines.join("\n");
          })
          .join("\n\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        `Answer one of these fixed business questions about the signed-in user's company:\n${QUESTION_MENU}\n` +
        "Use it when the user asks about revenue, orders, products, categories, cities, or one customer's orders. " +
        "It takes a named question, never SQL: each name is a query this server wrote and reviewed, so the model cannot read another company's rows or run something expensive. " +
        "Pick the closest name; if none fits, say what the ten questions cover instead of guessing. " +
        "Results are scoped to the caller's company and capped by limit.",
      inputSchema: businessQuestionSchema,
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit, customerEmail, productName }) => {
      const input: QuestionInput = {
        question,
        limit,
        customerEmail,
        productName,
      };

      const problem = validateQuestionInput(input);
      if (problem !== null) {
        return errorResult(problem);
      }

      let table: ResultTable;
      try {
        table = await answerQuestion(caller.orgId, input);
      } catch {
        return errorResult(
          "The business database could not be read, so the question was not answered. Try again in a moment.",
        );
      }

      const more = table.truncated
        ? `\n\nShowing ${limit} row(s); more exist. Raise limit for the rest.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `${questionDescription(question)}\n\n${tableToText(table)}${more}`,
          },
        ],
        structuredContent: { question, ...table },
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        `Run one fixed business question twice, once over the old flat spreadsheet (staging.flat_sales) and once over the normalized tables, for the signed-in user's orders:\n${QUESTION_MENU}\n` +
        "Use it when the user asks why normalization matters, what the old spreadsheet got wrong, or wants to see the anomalies: a customer recorded in two cities, a product recorded at two prices, several products in one cell, facts repeated on every row. " +
        "It reports where the two answers differ and lists the sheet's anomalies, so the model can explain the design instead of asserting it. " +
        "It takes a named question, never SQL, and only reads this company's orders.",
      inputSchema: businessQuestionSchema,
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        flat: resultTableSchema,
        normalized: resultTableSchema,
        identical: z.boolean(),
        differences: z.array(
          z.object({
            row: z.number(),
            column: z.string(),
            flat: z.unknown(),
            normalized: z.unknown(),
          }),
        ),
        anomalies: z.array(
          z.object({
            kind: z.string(),
            summary: z.string(),
          }),
        ),
        hasSheetRows: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit, customerEmail, productName }) => {
      const input: QuestionInput = {
        question,
        limit,
        customerEmail,
        productName,
      };

      const problem = validateQuestionInput(input);
      if (problem !== null) {
        return errorResult(problem);
      }

      let comparison;
      try {
        comparison = await compareDesigns(caller.orgId, input);
      } catch {
        return errorResult(
          "The business database could not be read, so the comparison was not run. Try again in a moment.",
        );
      }

      const summary = comparison.identical
        ? "The flat sheet and the normalized tables agree on this question, row for row."
        : `The two designs disagree: ${comparison.differences.length} cell(s) differ across ${comparison.flat.rows.length} sheet row(s) and ${comparison.normalized.rows.length} normalized row(s).`;

      const differences = comparison.differences
        .slice(0, 5)
        .map(
          (difference) =>
            `- row ${difference.row}, ${difference.column}: sheet ${renderCell(difference.flat)} vs normalized ${renderCell(difference.normalized)}`,
        )
        .join("\n");

      const anomalies = comparison.anomalies
        .map((anomaly) => `- ${anomaly.summary}`)
        .join("\n");

      const text = [
        `Question ${question}: ${questionDescription(question)}`,
        "",
        summary,
        ...(differences === "" ? [] : ["", "First differences:", differences]),
        "",
        "Flat sheet result:",
        tableToText(comparison.flat),
        "",
        "Normalized result:",
        tableToText(comparison.normalized),
        "",
        "Why the designs differ:",
        anomalies === "" ? "- No anomaly found in the sheet." : anomalies,
      ].join("\n");

      return {
        content: [{ type: "text", text }],
        structuredContent: comparison,
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the signed-in user's orders, newest first, one row per order with its date, customer, line count, units and total. Filter by a date range (from and to, inclusive), a customer's email, or a product the order contains. Results are paged: each page has at most limit orders (1 to 50), and if the result includes a nextCursor, call list_orders again with the same filters and that cursor for the next page. Use this when the user asks to see, browse or page through orders, or filter orders by date, customer or product; use answer_business_question or get_sales_summary for totals instead.",
      inputSchema: listOrdersInputSchema,
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            customerName: z.string(),
            customerEmail: z.string(),
            lines: z.number().int(),
            units: z.number().int(),
            total: z.number(),
          }),
        ),
        nextCursor: z.string().optional(),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from, to, customerEmail, productName, limit, cursor }) => {
      if (from !== undefined && to !== undefined && from > to) {
        return errorResult(
          `from (${from}) must be on or before to (${to}). Call list_orders again with the dates in order.`,
        );
      }
      if (cursor !== undefined && decodeOrderCursor(cursor) === null) {
        return errorResult(ORDER_CURSOR_INVALID);
      }

      let page: OrderPage;
      try {
        page = await listOrders(caller.orgId, {
          from,
          to,
          customerEmail,
          productName,
          limit,
          cursor,
        });
      } catch {
        return errorResult(
          "The business database could not be read, so the orders were not listed. Try again in a moment.",
        );
      }

      const table: ResultTable = {
        columns: [
          "order_id",
          "order_date",
          "customer_name",
          "customer_email",
          "lines",
          "units",
          "total",
        ],
        rows: page.orders.map((order) => ({
          order_id: order.orderId,
          order_date: order.orderDate,
          customer_name: order.customerName,
          customer_email: order.customerEmail,
          lines: order.lines,
          units: order.units,
          total: order.total,
        })),
        truncated: page.truncated,
      };

      let text: string;
      if (page.orders.length === 0) {
        text =
          cursor === undefined
            ? "No orders matched those filters."
            : "No more orders after this cursor. Omit the cursor to start again from the newest orders.";
      } else {
        const more =
          page.nextCursor === undefined
            ? ""
            : `\n\nMore orders exist. Call list_orders again with the same filters and cursor "${page.nextCursor}".`;
        text = `Showing ${page.orders.length} order(s), newest first:\n${tableToText(table)}${more}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: page,
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Summarize the signed-in user's sales by month, product or customer, using the same fixed queries as answer_business_question. By month: revenue and order count per month. By product: top products by revenue with category and units. By customer: top customers by revenue with city and order count. Use this for totals and rankings; use list_orders to browse individual orders. Results are scoped to the caller's company and capped by limit (grouping by month returns every month, at most 12 rows).",
      inputSchema: salesSummaryInputSchema,
      outputSchema: z.object({
        groupBy: z.enum(SUMMARY_GROUPS),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, limit }) => {
      let summary: SalesSummary;
      try {
        summary = await getSalesSummary(caller.orgId, { groupBy, limit });
      } catch {
        return errorResult(
          "The business database could not be read, so the summary was not calculated. Try again in a moment.",
        );
      }

      const label: Record<SummaryGroup, string> = {
        month: "Revenue and order count by month.",
        product: "Products ranked by revenue, with category and units.",
        customer: "Customers ranked by revenue, with city and order count.",
      };
      const more = summary.truncated
        ? `\n\nShowing ${limit} row(s); more exist. Raise limit for the rest.`
        : "";

      return {
        content: [
          {
            type: "text",
            text: `${label[groupBy]}\n\n${tableToText(summary)}${more}`,
          },
        ],
        structuredContent: summary,
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for the signed-in user's company, inserting the order and all of its order_items in one transaction. Requires an existing customer's email and 1 to 50 different products, each named exactly as the catalogue stores it and ordered in whole units. The model never supplies a price or total: each line copies the product's current catalogue price into unit_price. Use it when the user asks to record, place or create an order. Each call creates a new order, so after a timeout or connection error call list_orders for the newest orders to check whether it was saved before retrying. Validation failures explain exactly what to fix, and nothing is written when validation fails.",
      inputSchema: createOrderInputSchema,
      outputSchema: z.object({
        order: z.object({
          orderId: z.string(),
          orderDate: z.string(),
          customerName: z.string(),
          customerEmail: z.string(),
          lines: z.number().int(),
          units: z.number().int(),
          total: z.number(),
          items: z.array(
            z.object({
              lineNo: z.number().int(),
              productName: z.string(),
              quantity: z.number().int(),
              unitPrice: z.number(),
              lineTotal: z.number(),
            }),
          ),
        }),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerEmail, orderDate, items }) => {
      const date = orderDate ?? new Date().toISOString().slice(0, 10);

      let result: CreateOrderResult;
      try {
        result = await createOrder(caller.orgId, {
          customerEmail,
          orderDate: date,
          items,
        });
      } catch {
        return errorResult(
          "The order could not be confirmed as saved because the business database was not reachable. Call list_orders for the newest orders to check whether it was created before trying again.",
        );
      }

      if (result.outcome === "invalid") {
        return errorResult(result.message);
      }

      const order = result.order;
      const itemLines = order.items
        .map(
          (item) =>
            `- ${item.lineNo}. ${item.productName} x ${item.quantity} at ${item.unitPrice.toFixed(2)} = ${item.lineTotal.toFixed(2)}`,
        )
        .join("\n");

      return {
        content: [
          {
            type: "text",
            text: `Created order ${order.orderId} for ${order.customerName} (${order.customerEmail}) on ${order.orderDate}: ${order.lines} line(s), ${order.units} unit(s), total ${order.total.toFixed(2)}.\n${itemLines}`,
          },
        ],
        structuredContent: { order },
      };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Show the saved notes with their IDs as short previews, newest first on each page. Use it when the user asks 'what have I got', 'what did I write down' or 'show me my notes', or mentions a note without giving its ID. Always read saved notes from this tool; do not rely on conversation memory. If the result says more notes are available, call list_notes again with the cursor before deciding which note is newest. Previews are not the full text: call get_note with an ID to read a note in full.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit must be 50 or fewer.")
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string({
            error: "cursor must be a string from an earlier list_notes result.",
          })
          .min(1, "cursor cannot be empty; omit it to get the first page.")
          .max(
            1024,
            "cursor is too long to be one this server issued; omit it to get the first page.",
          )
          .optional()
          .describe(
            "The cursor from an earlier list_notes result. Omit it to get the first page.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema),
        nextCursor: z.string().optional(),
        truncated: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      let kvCursor: string | undefined;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        if (decoded === null) {
          return errorResult(CURSOR_INVALID);
        }
        kvCursor = decoded;
      }

      let page: KVNamespaceListResult<unknown, string>;
      try {
        page = await env.NOTES.list({
          prefix: notesPrefix,
          limit,
          cursor: kvCursor,
        });
      } catch {
        return errorResult(
          cursor === undefined ? STORE_READ_FAILED : CURSOR_UNREADABLE,
        );
      }

      const notes = page.keys
        .map((key) => {
          const metadata = noteMetadataSchema.safeParse(key.metadata);
          return {
            id: key.name.slice(notesPrefix.length),
            kind: metadata.success ? metadata.data.kind : ("other" as const),
            createdAt: metadata.success ? metadata.data.createdAt : "",
            // A note whose summary is missing can still be opened by ID, so
            // say that rather than showing an empty preview as if it were real.
            preview: metadata.success
              ? metadata.data.preview
              : "(summary unavailable; open this note by ID)",
          };
        })
        // KV lists by key, not by time, so a page arrives in key order. Sort it
        // newest first, which reads naturally when all the notes fit on one
        // page; later pages can still hold newer notes, so the text below tells
        // the model to follow nextCursor before calling any note the newest.
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      const nextCursor =
        page.list_complete || page.cursor === undefined
          ? undefined
          : encodeCursor(page.cursor);
      const structuredContent = {
        notes,
        truncated: nextCursor !== undefined,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };

      let text: string;
      if (notes.length === 0 && nextCursor !== undefined) {
        // KV can return an empty page with more keys behind it (tombstones).
        text = `This page had no notes, but more may follow. Call list_notes again with cursor "${nextCursor}".`;
      } else if (notes.length === 0 && cursor !== undefined) {
        text =
          "No more notes after this cursor. Omit the cursor to start again from the newest notes.";
      } else if (notes.length === 0) {
        text = "No notes yet. Create one with create_note.";
      } else {
        const more =
          nextCursor === undefined
            ? ""
            : `\nMore are available; call list_notes again with cursor "${nextCursor}".`;
        text = `Showing ${notes.length} note(s), newest first on this page:\n${notes
          .map(summaryLine)
          .join("\n")}${more}`;
      }

      return {
        content: [{ type: "text", text }],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Read one saved note in full by its ID. Use it when the user asks to open or read a note, or when you already have an ID from list_notes or create_note. If you do not have an ID, call list_notes first.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      outputSchema: z.object({
        note: noteSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const lookup = await lookupNote(notesPrefix, id);

      if (lookup.outcome === "store-error") {
        return errorResult(STORE_READ_FAILED);
      }
      if (lookup.outcome === "missing") {
        return errorResult(
          `No note with ID "${id}". It may have been deleted, or the ID may be wrong. Call list_notes to see the notes that exist.`,
        );
      }
      if (lookup.outcome === "unreadable") {
        return errorResult(
          `Note "${id}" is stored in a format this server cannot read. Do not retry; tell the user the note needs repair.`,
        );
      }

      const note = lookup.note;
      return {
        content: [
          {
            type: "text",
            text: `Note ${note.id} (${note.kind}, created ${note.createdAt}):\n${note.text}`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save, remember or jot down a note about a customer or a conversation. Use it whenever the user asks you to remember, record, save or jot something down; always call this tool rather than just acknowledging it. Returns the new note's ID, which get_note and delete_note need.",
      inputSchema: z.object({
        text: z
          .string({ error: "text is required: include the note itself." })
          .trim()
          .min(1, "text cannot be empty or only spaces; include the note itself.")
          .max(
            MAX_NOTE_TEXT,
            `text must be ${MAX_NOTE_TEXT} characters or fewer; shorten it and try again.`,
          )
          .describe(
            "The note itself, up to 2000 characters. Include who, what was said and any next step.",
          ),
        kind: z
          .enum(NOTE_KINDS, { error: kindErrorMessage })
          .default("other")
          .describe(
            "What the note records: a call, a meeting, an order, a follow-up, or other. Defaults to other.",
          ),
      }),
      outputSchema: z.object({
        note: noteSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ text, kind }) => {
      const note = {
        id: newNoteId(),
        text,
        kind,
        createdAt: new Date().toISOString(),
      };

      try {
        await env.NOTES.put(`${notesPrefix}${note.id}`, JSON.stringify(note), {
          metadata: {
            kind: note.kind,
            createdAt: note.createdAt,
            preview: previewOf(note.text),
          } satisfies NoteMetadata,
        });
      } catch {
        return errorResult(STORE_WRITE_FAILED);
      }

      // A new note means a new note:// resource. The notification goes through
      // the handler, not this per-request server: the handler owns the
      // subscriptions/listen bus, and with no stream open this is a no-op.
      // KV is eventually consistent, so a client that re-lists at once may not
      // see the note yet; it will on a later list.
      handler.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note ${note.id} (${note.kind}).`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one saved note by ID. Use it only when the user asks to delete, remove or get rid of a specific note, after confirming which note they mean, because the note cannot be recovered. Get the ID from list_notes or get_note.",
      inputSchema: z.object({
        id: noteIdSchema,
      }),
      outputSchema: z.object({
        deleted: noteSummarySchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const lookup = await lookupNote(notesPrefix, id);

      if (lookup.outcome === "store-error") {
        return errorResult(STORE_DELETE_READ_FAILED);
      }
      if (lookup.outcome === "missing") {
        return errorResult(
          `No note with ID "${id}", so nothing was deleted. It may already be gone, or the ID may be wrong. Call list_notes to check the current notes.`,
        );
      }
      if (lookup.outcome === "unreadable") {
        return errorResult(
          `Note "${id}" is stored in a format this server cannot read, so nothing was deleted. Do not retry; tell the user the note needs repair.`,
        );
      }

      try {
        await env.NOTES.delete(`${notesPrefix}${id}`);
      } catch {
        return errorResult(STORE_DELETE_FAILED);
      }

      // The note no longer exists, so note://<id> is gone from the resource
      // list. Only clients listening on the handler's subscriptions stream
      // hear this; everyone else discovers the change on their next list.
      handler.notify.resourcesChanged();

      const deleted = {
        id: lookup.note.id,
        kind: lookup.note.kind,
        createdAt: lookup.note.createdAt,
        preview: previewOf(lookup.note.text),
      };

      return {
        content: [
          {
            type: "text",
            text: `Deleted note ${deleted.id} (${deleted.kind}): ${deleted.preview}`,
          },
        ],
        structuredContent: { deleted },
      };
    },
  );

  /**
   * Resources are the second primitive: read-only data at an address that the
   * host app or the user attaches, not a function the model chooses to call.
   * One template covers every note, so a new note needs no new registration.
   *
   * Both callbacks are closed over this caller's prefix, so the resource list
   * and every note:// read are already limited to the signed-in user before
   * any ID is compared.
   */
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: () => listNoteResources(notesPrefix),
    }),
    {
      title: "Saved note",
      description:
        "A note saved in Stockroom, read as plain text. Its URI is note://<id>, where <id> is a note ID such as note_1a2b3c4d5e6f. Lists up to 200 notes; use the list_notes tool to page through them all.",
      mimeType: "text/plain",
      // A note belongs to one person, so a shared cache must never hold it.
      // "private" says exactly that: only the caller's own cache may keep it.
      cacheHint: { cacheScope: "private", ttlMs: 30_000 },
    },
    async (uri, { id }) => {
      // A URI template can match a list. A note ID is a single value, so take
      // the first, and treat anything malformed as a note that does not exist.
      const noteId = Array.isArray(id) ? id[0] : id;

      if (typeof noteId !== "string" || !noteIdSchema.safeParse(noteId).success) {
        throw new ResourceNotFoundError(uri.href);
      }

      const lookup = await lookupNote(notesPrefix, noteId);

      if (lookup.outcome === "store-error") {
        throw new Error(STORE_READ_FAILED);
      }
      if (lookup.outcome !== "found") {
        // The spec requires a JSON-RPC error for a missing resource, never an
        // empty contents array; the SDK turns this into Invalid Params (-32602).
        throw new ResourceNotFoundError(uri.href);
      }

      // The text is returned verbatim, so attaching the resource reproduces
      // the note rather than a summary of it.
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: lookup.note.text,
          },
        ],
      };
    },
  );

  /**
   * The third primitive: a prompt is a message template the user picks (a
   * slash command or a menu item) and fills in. The server writes the words;
   * the user decides when to send them. That is the opposite of a tool, where
   * the model decides. So this handler reads and writes no notes: it returns
   * instructions, and the model does the work with the tools it already has
   * (and any note the host has attached as a resource).
   *
   * The arguments arrive as strings from the client. argsSchema still checks
   * them: an unknown tag is refused with Invalid Params (-32602) before this
   * handler runs, which is why the handler can trust `tag`.
   */
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize the saved notes, grouped by kind and citing each note's ID. Optionally limit the summary to one kind of note.",
      argsSchema: z.object({
        tag: z
          .enum(NOTE_KINDS, { error: tagErrorMessage })
          .optional()
          .describe(
            "Limit the summary to notes of one kind: call, meeting, order, follow_up or other. Omit it to summarize every note.",
          ),
      }),
    },
    ({ tag }) => {
      const subject =
        tag === undefined ? "the saved notes" : `the saved ${tag} notes`;

      // Only the wording depends on the argument. A prompt must not touch the
      // store: it describes the work, and the tools do it.
      const filter =
        tag === undefined
          ? ""
          : ` Include only notes whose kind is "${tag}": list_notes returns every kind, so follow the cursor to the end and keep the ones that match.`;

      const lines = [
        `Summarize ${subject} in Stockroom.${filter}`,
        "",
        "How to do it:",
        "1. Call list_notes to read the saved notes, newest first. If the result includes a nextCursor, call list_notes again with that cursor until it does not, so no note is missed.",
        "2. Read each note you will summarize in full with get_note; a preview is not the note. If a note is already attached to this conversation as the resource note://<id>, you may use that text instead of calling get_note for it.",
        "3. Group the summary by note kind (call, meeting, order, follow_up, other), newest first within each group.",
        "4. Cite the note ID for every point, for example note_1a2b3c4d5e6f, so the user can open it as note://<id>.",
        "5. Use only what the notes say. Do not fill gaps from conversation memory or invent details, and say when a note is unclear.",
        "6. If nothing matches, say so plainly and name the kinds of note that do exist, rather than inventing a summary.",
        "",
        "Keep it short: a few bullets per group, then the one or two next steps the notes suggest.",
      ];

      return {
        messages: [
          {
            role: "user" as const,
            content: { type: "text" as const, text: lines.join("\n") },
          },
        ],
      };
    },
  );

  return server;
}

// Created once per Worker instance. The handler itself is stateless: it calls
// createServer() for every incoming request.
const handler = createMcpHandler(createServer, {
  route: "/mcp",
  // This is a public, bearer-token API and /mcp never reads a cookie, so
  // authority comes from the token alone and any origin may call it. The
  // wildcard lets a browser-based MCP client read the responses, including the
  // 401 challenge that starts sign-in. Narrow this (and corsOptions.origin) if
  // /mcp is ever put behind a cookie-based session, where an ambient credential
  // would make a wildcard origin a CSRF risk.
  corsOptions: { origin: "*" },
  allowedOriginHostnames: "*",
});

/**
 * Adds CORS headers to a refusal from the auth gate.
 *
 * The MCP handler adds its own CORS headers to everything it answers, but the
 * 401 (no or bad token), 403 (no membership) and 503 (database down) responses
 * are built before it runs. Without an `Access-Control-Allow-Origin` a browser
 * client sees a CORS failure instead of the 401, so it cannot read
 * `WWW-Authenticate` and never starts the sign-in flow.
 */
function withMcpCors(response: Response): Response {
  const headers = new Headers(response.headers);

  if (!headers.has("access-control-allow-origin")) {
    headers.set("access-control-allow-origin", "*");
  }

  // Expose the challenge header, keeping whatever the response already exposes
  // (the handler names mcp-session-id).
  const exposed = new Set(
    (headers.get("access-control-expose-headers") ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
  );
  exposed.add("WWW-Authenticate");
  headers.set("access-control-expose-headers", [...exposed].join(", "));

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * A refusal that happens before any MCP response is framed: no usable token, or
 * a valid token whose authority has gone. This is plain OAuth error JSON, the
 * shape clients expect from an authorization check, not a JSON-RPC error.
 */
function authError(
  status: number,
  error: string,
  description: string,
): Response {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function authInfoFor(claims: AccessTokenClaims, caller: Caller): AuthInfo {
  return {
    // The verified payload carries no raw bearer string, so `jti` is the token's
    // own identifier: enough to log which grant a call used, and not a secret.
    token: typeof claims.jti === "string" ? claims.jti : "verified-token",
    clientId:
      typeof claims.client_id === "string" ? claims.client_id : "unknown-client",
    scopes:
      typeof claims.scope === "string"
        ? claims.scope.split(" ").filter((scope) => scope !== "")
        : [],
    expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
    resource: new URL(resource),
    // The tools' only source of identity. `createServer` reads this, and nothing
    // downstream accepts a company or user ID as an argument.
    extra: { userId: caller.userId, orgId: caller.orgId, role: caller.role },
  };
}

/**
 * The half of a `/mcp` request that runs after the token's signature, issuer,
 * audience and expiry have been checked.
 *
 * Exported so tests can drive it with forged claims: everything below is the
 * real path, including the membership lookup, but the 401 boundary is tested
 * separately through the Worker's own entry point.
 */
export async function handleVerifiedMcpRequest(
  request: Request,
  claims: AccessTokenClaims,
): Promise<Response> {
  const identity = identityFromClaims(claims);

  if (identity === null) {
    return authError(
      403,
      "access_denied",
      "The access token names no user or company. Sign in again from the client so it can ask for both.",
    );
  }

  let caller: Caller | null;
  try {
    // The role is re-read on every request, so a removal or a demotion takes
    // effect on the next call rather than when the token expires.
    caller = await findMembership(identity);
  } catch {
    return authError(
      503,
      "temporarily_unavailable",
      "The sign-in database could not be reached, so this call was not run. Try again in a moment.",
    );
  }

  if (caller === null) {
    return authError(
      403,
      "access_denied",
      "You are not a member of this company any more, so this call was not run. Ask a company admin to add you again, then sign in from the client.",
    );
  }

  return handler.fetch(request, { authInfo: authInfoFor(claims, caller) });
}

// The authorization gate in front of /mcp. `requireMcpAuth` verifies the bearer
// token against this Worker's own signing keys (no network call), and answers an
// unauthenticated request with the RFC 9728 `WWW-Authenticate` header that tells
// the client where to find the protected-resource metadata.
const protectedMcp = requireMcpAuth(auth, handleVerifiedMcpRequest, {
  issuer,
  resource,
});

export default {
  // The Worker has three jobs: serve MCP on /mcp, act as the OAuth
  // authorization server under /api/auth (plus the /.well-known discovery
  // documents clients look for first), and serve the two pages that sign-in
  // and consent happen on.
  //
  // The tools read bindings through the `env` import from "cloudflare:workers",
  // because the handler factory is called with no arguments. This parameter is
  // the same bindings object, so the underscore keeps it from shadowing that
  // import and confusing a reader about which `env` a tool uses. The execution
  // context is not needed: nothing here schedules work past the response.
  async fetch(request, _env) {
    const { pathname } = new URL(request.url);

    if (
      pathname.startsWith(`${AUTH_BASE_PATH}/`) ||
      pathname.startsWith("/.well-known/")
    ) {
      return auth.handler(request);
    }

    if (pathname === "/sign-in" || pathname === "/consent") {
      // These pages only render a form; a state-changing request belongs on
      // Better Auth's own POST endpoints under /api/auth.
      if (request.method !== "GET") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: {
            allow: "GET",
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      return pathname === "/sign-in" ? signInPage(request) : consentPage(request);
    }

    if (pathname === "/mcp") {
      // A browser's CORS preflight never carries an Authorization header, so it
      // must be answered before the token gate; otherwise every browser-based
      // client fails before its first real request. The handler owns the CORS
      // policy and still applies its own host and origin checks.
      if (request.method === "OPTIONS") {
        return handler.fetch(request);
      }

      // The gate: no valid token means no MCP session, and the refusal tells
      // the client where the authorization server is.
      return withMcpCors(await protectedMcp(request));
    }

    return errorPage(
      "Not found",
      "This server answers on /mcp and serves its own sign-in and consent pages.",
      404,
    );
  },
} satisfies ExportedHandler<Env>;
