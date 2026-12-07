import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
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
 * Scope note: this step has no authentication yet, so every note is shared by
 * anyone who can reach the server. Step 04 adds sign-in and makes notes
 * per-user; step 07 adds companies. Do not run this as a real notes service.
 */

const NOTE_PREFIX = "note:";
const PREVIEW_LENGTH = 120;
const MAX_NOTE_TEXT = 2_000;
const CURSOR_PREFIX = "v1.";

const NOTE_KINDS = ["call", "meeting", "order", "follow_up", "other"] as const;

const kindErrorMessage = `kind must be one of: ${NOTE_KINDS.join(", ")}.`;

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
 * Reads and validates one note. Both read tools need the same four outcomes,
 * so they map this result to their own messages instead of duplicating the
 * KV call and the schema check.
 */
async function lookupNote(id: string): Promise<NoteLookup> {
  let stored: unknown;
  try {
    stored = await env.NOTES.get(`${NOTE_PREFIX}${id}`, "json");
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

/**
 * Builds a fresh MCP server for one request.
 *
 * The handler calls this factory for every request, so nothing registered here
 * survives from one request to the next. The notes themselves are in KV, so
 * they do survive.
 */
function createServer() {
  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.1.0",
  });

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
          prefix: NOTE_PREFIX,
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
            id: key.name.slice(NOTE_PREFIX.length),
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
      const lookup = await lookupNote(id);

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
        await env.NOTES.put(`${NOTE_PREFIX}${note.id}`, JSON.stringify(note), {
          metadata: {
            kind: note.kind,
            createdAt: note.createdAt,
            preview: previewOf(note.text),
          } satisfies NoteMetadata,
        });
      } catch {
        return errorResult(STORE_WRITE_FAILED);
      }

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
      const lookup = await lookupNote(id);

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
        await env.NOTES.delete(`${NOTE_PREFIX}${id}`);
      } catch {
        return errorResult(STORE_DELETE_FAILED);
      }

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

  return server;
}

// Created once per Worker instance. The handler itself is stateless: it calls
// createServer() for every incoming request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // The tools read bindings through the `env` import from "cloudflare:workers",
  // because the handler factory is called with no arguments. This parameter is
  // the same bindings object, so the underscore keeps it from shadowing that
  // import and confusing a reader about which `env` a tool uses.
  fetch(request, _env, ctx) {
    return handler(request, _env, ctx);
  },
} satisfies ExportedHandler<Env>;
