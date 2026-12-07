https://learn-mcp-step-02.aleeayesha929.workers.dev/mcp

# Step 02 — Designing Good Tools: notes

**Live MCP endpoint:** https://learn-mcp-step-02.aleeayesha929.workers.dev/mcp
**Worker:** `learn-mcp-step-02`
**Storage:** Workers KV namespace `learn-mcp-step-02-notes`, bound as `NOTES`

## What I built

The step 1 demo tools are replaced by a notes toolset for Stockroom's sales reps:

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Page through saved notes as short previews with their IDs | `readOnlyHint: true` |
| `get_note` | Read one note in full by ID | `readOnlyHint: true` |
| `create_note` | Save a note, with a `kind` (call, meeting, order, follow_up, other) | write, not destructive |
| `delete_note` | Permanently delete one note by ID | `destructiveHint: true` |

Every tool returns `structuredContent` (an object with the tool's real result) as well as a
short text summary, so both a model and a UI can use the answer.

## Choices I made and why

- **KV, not memory.** Cloudflare runs many copies of a Worker and replaces them at any time,
  so a note held in a variable or a `Map` would vanish between calls. The notes live in KV,
  keyed `note:<id>`, with metadata (`kind`, `createdAt`, `preview`) so `list_notes` can show
  previews without a second read per note.
- **Descriptions are prompts.** Each description says when to use the tool and what it
  returns, in the words a user would use ("remember", "jot down", "what have I got", "show me
  my notes"). `list_notes` also says not to rely on conversation memory, which is the mistake
  ChatGPT makes with its built-in memory.
- **Tight schemas.** `text` is required, trimmed and capped at 2000 characters; `kind` is an
  enum; IDs must look like `note_1a2b3c4d5e6f`; `limit` is 1–50; `cursor` has a length bound.
  Invalid input fails early with a message that says how to fix it.
- **Pagination.** `list_notes` returns a wrapped cursor (`v1.` + base64url). A cursor this
  server did not issue is rejected with a message telling the model to call it without a
  cursor, instead of an opaque store error.
- **Errors are results, not throws.** Not found, unreadable note, bad input and store failures
  all come back as `isError: true` with text the model can act on. A thrown error would become
  a transport failure the model cannot learn from.
- **No state in the Worker.** `createMcpHandler` builds a fresh `McpServer` per request;
  the only state is in KV.
- **A deliberately bad tool.** `src/bad-tool-design.ts` defines a vague `notes` tool with a
  loose `z.any()` schema and no description. It is never imported, so it is type-checked but
  not deployed. `TOOL-DESIGN-COMPARISON.md` explains point by point why `create_note` is
  picked correctly more often.

## How to run it

```powershell
cd step-02-tool-design
npm install
npm run dev      # local Worker on http://localhost:8787/mcp
npm test         # 20 tests in the real Workers runtime
npm run deploy   # deploy to my Cloudflare account
```

One-time setup (already done): create the KV namespace, then put its id in `wrangler.jsonc`.

```powershell
npx wrangler kv namespace create learn-mcp-step-02-notes
```

This step needs no secret values, so there is no `.dev.vars` to keep out of git. No
connection strings, API tokens or account ids beyond the KV namespace id are in the repo.

## How to test it in the clients

**Claude (claude.ai or Claude Desktop):** Settings → Connectors → Add custom connector, then
paste the `/mcp` URL above. In a new chat, ask the five prompts below and check the tool that
runs. `claude.png` shows the notes tools being used.

**ChatGPT (custom MCP server / developer mode):** add the same URL as a connector, then start
a **new chat** with **memory off** (or ask a question the connector must answer), so the answer
can only come from this server. A reply from ChatGPT's own memory ("Memory updated") is not
evidence that the connector worked: the screenshot should show a tool call, a `note_…` ID, or
data that only this server holds.

## Prompts I tried

Worded the way a user would, without naming any tool:

1. "Note that Sara at Multan Retail wants a January quote — we met in person."
2. "Call Ali at Karachi Foods wants a price list by Friday. Make a note of that."
3. "What have I written down so far?"
4. "Read me the whole note about the Faisalabad distributor — not just the summary."
5. "The Faisalabad delivery note is out of date now. Delete it."

Expected: 1 and 2 → `create_note`; 3 → `list_notes`; 4 → `get_note` (after `list_notes`);
5 → `list_notes` to find the ID, then `delete_note`.

## Limits I know about

- **No authentication yet.** Anyone with the URL can read, create and delete every note.
  Sign-in arrives in step 4, per-user scoping there, companies in step 7.
- **KV is eventually consistent.** A new note can take up to a minute to appear in another
  location; a delete can likewise lag. That is the store, not a bug in the tool.
- **KV lists by key, not by time.** IDs are random, so each page is sorted newest first but
  later pages can hold newer notes. The text tells the model to follow `nextCursor` before
  calling a note the newest. Proper ordering arrives with SQL in steps 5 and 6.
- **Notes cap at 2000 characters and `limit` at 50** to keep responses small.

## Practice questions

Practice: <!-- answer here before checking, e.g. "Practice: 1 B, 2 D, 3 A, …" -->

## Reflection

<!-- In your own words, one line each. Do not let an AI write these. -->

- **What I learned:**
- **What was hard, and how I got past it:**
- **What I will learn next on my own:**
