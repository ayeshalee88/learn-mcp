import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

/**
 * Builds a fresh MCP server for one request.
 *
 * The handler calls this factory for every request, so nothing registered here
 * survives from one request to the next. That is what makes the server
 * stateless: any Worker isolate can answer any request.
 */
function createServer() {
  const server = new McpServer({
    name: "stockroom-sales-assistant",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a friendly greeting for a person's name. Use it when the user asks for a greeting or a short hello.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(80)
          .describe("The person's name, for example 'Ayesha'."),
      }),
      outputSchema: z.object({
        greeting: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome from Stockroom's sales assistant.`;

      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Use it whenever the user asks what time or date it is. Optionally accepts an IANA time zone such as 'Asia/Karachi' or 'America/New_York'; defaults to UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA time zone name, for example 'Asia/Karachi'. Omit it to use UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        iso: z.string(),
        formatted: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? DEFAULT_TIMEZONE;
      const now = new Date();

      try {
        const formatted = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);

        const result = {
          timezone: zone,
          iso: now.toISOString(),
          formatted,
        };

        return {
          content: [{ type: "text", text: `It is ${formatted} (${zone}).` }],
          structuredContent: result,
        };
      } catch {
        // An unknown zone is a mistake the model can fix, so return a
        // readable tool error instead of throwing.
        return {
          content: [
            {
              type: "text",
              text: `Unknown time zone "${zone}". Use an IANA name such as "Asia/Karachi", or omit the argument to use UTC.`,
            },
          ],
          isError: true,
        };
      }
    },
  );

  return server;
}

// Created once per Worker instance. The handler itself is stateless: it calls
// createServer() for every incoming request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
