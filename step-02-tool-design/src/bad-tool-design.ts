/**
 * A deliberately bad tool, kept only for comparison with the real one.
 *
 * This file is never imported by `src/index.ts`, so the deployed server does
 * not register it. Read it beside `TOOL-DESIGN-COMPARISON.md`.
 *
 * It is a bad version of `create_note`. Every flaw is marked with a comment.
 */
import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer) {
  server.registerTool(
    // 1. A vague name. "notes" is a noun: create, list, read or delete?
    "notes",
    {
      // 2. No title and no description, so the model has only the name and
      //    schema to decide whether this is the right tool.
      //
      // 3. A loose schema: one untyped field, nothing required, no limits.
      inputSchema: z.object({
        // z.any() is the flaw. It accepts a string, an object, a number or
        // nothing at all, so the model gets no guidance about what to send.
        data: z.any(),
      }),
    },
    async ({ data }) => {
      // 4. No ID, no metadata, no output schema, no error handling. The
      //    timestamp key also collides when two calls share a millisecond.
      await env.NOTES.put(`note:${Date.now()}`, JSON.stringify(data) ?? "null");

      // 5. "Done" gives the model nothing it can use in the next call.
      return { content: [{ type: "text", text: "Done" }] };
    },
  );
}
