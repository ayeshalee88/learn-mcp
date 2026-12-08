# Step 03: Resources and Prompts

Live MCP URL: https://learn-mcp-step-03.aleeayesha929.workers.dev/mcp

## What I built

The step 2 notes server, now also exposing each saved note as a resource (`note://{id}`) and one prompt, `summarize_notes`, with an optional `tag`. The four notes tools still work, so the same notes can be reached as a tool, a resource and a prompt.

## How I tested it

- **Claude (`claude.png`):** attached a note as a resource and asked for a two-sentence summary. Claude read it from my server and summarised it correctly, so `resources/list` and `resources/read` work end to end.
- **Claude (`claude-2.png`):** ran the `summarize_notes` prompt with the tag `meeting`. It used only the meeting note about Sara at Multan Retail, so the tag filter works.
- **ChatGPT (`chatgpt.png`):** with Memory off and no authentication, I asked it to use the Learn MCP Step 03 connector to list my notes. It called `list_notes` and showed my 3 saved notes, newest first, with their IDs, tags and dates. I tested only the tools in ChatGPT, not resources or prompts.

## What each client shows

| Client | Tools (`list_notes`, `get_note`) | Resources (attach a note) | Prompts (`summarize_notes`) |
| --- | --- | --- | --- |
| Claude | Yes: `list_notes` worked, a note attached and read correctly | Yes: attached `note://…` in the composer and Claude used its text | Yes: `summarize_notes` ran, and the `tag` filter applied |
| ChatGPT (custom MCP server) | Yes: `list_notes` returned all 3 notes, newest first | Not tested in this pass | Not tested in this pass |

ChatGPT shows **tools only** in this pass. I could not reach resources or prompts there, so this step's ChatGPT evidence is the tool calls above. The MCP Inspector is the way to prove the resource and prompt are served when a client does not show them.

## The three primitives, and who controls each

| Primitive | What it is | Who decides it is used |
| --- | --- | --- |
| **Tool** | A callable function with a schema and a result; may read or write | **The model**, from its name, description and schema; the host still enforces permissions |
| **Resource** | Read-only data at a URI (`note://…`), read rather than called | **The app or the user**, who decides what to browse or attach |
| **Prompt** | A named message template with arguments, no side effects | **The user**, who picks it from a menu and fills in the arguments |

So: anything the model must be able to reach on its own is a tool, because a resource is never read by the model; anything attached as context is a resource; anything a person starts is a prompt.

## Notes as resources

- `note://{id}` is a **resource template**, so one registration covers every note, including notes created later.
- `resources/list` comes from the KV key list, newest first, capped at 200 notes. The SDK flattens a template's list into `resources/list` and drops any cursor, so this list cannot page the way `list_notes` can.
- `resources/read` returns the note's **text verbatim** as `text/plain`; a missing or malformed note is a JSON-RPC error (`-32602`), never an empty `contents`.
- `create_note` and `delete_note` call `handler.notify.resourcesChanged()`. That reaches only clients holding an open `subscriptions/listen` stream on the same handler; with nobody listening it is a no-op, which is fine because the list is pull-based.
- The resource is marked `cacheScope: "private"`. Notes are shared today, so `"public"` would be legal, but private stays correct in step 4, when a note belongs to the signed-in user.

## The `summarize_notes` prompt

- `prompts/list` advertises one prompt with one optional argument, `tag` (a note kind: `call`, `meeting`, `order`, `follow_up`, `other`).
- `prompts/get` returns a single **user** message telling the model to call `list_notes` (following `nextCursor`), read each note with `get_note` (or use a note already attached as `note://<id>`), group by kind, cite note IDs, and say so plainly when nothing matches.
- The handler reads and writes nothing: a prompt supplies words, and the tools do the work.
- An unknown `tag` is refused with `-32602` by the argument schema before the handler runs.

## Why MCP prompts are rarely used today

A prompt is a template the **user** has to choose, and that puts three limits on it:

1. **The user has to know it exists,** and the client has to have somewhere to show it. If a client does not surface prompts, the server's prompts are invisible.
2. **The model cannot start one mid-task.** Only a person can, so a prompt helps when someone already knows the procedure they want.
3. **It is static text with string arguments:** no progressive disclosure, no supporting files, no "read this only if it applies".

That is why prompts survive in the spec for simple, human-initiated templates, while reusable procedures have moved to skills.

## How a skill served over MCP differs

A skill is packaged know-how (instructions plus optional files) that teaches the model how to do a job well with the server's tools. Skills over MCP (`io.modelcontextprotocol/skills`) is a Beta extension.

| | Prompt | Skill over MCP |
| --- | --- | --- |
| **Who picks it** | The user, from the client's menu | The model, from the skill's description, when the task matches |
| **When it loads** | Only when the user chooses it, before work starts | On demand, mid-task, and only the parts needed |
| **Across clients** | Depends on the client showing prompts at all | Travels over the connection, so every client gets it; the client may ask the user to approve it |
| **What it can carry** | One message template with string arguments | Instructions plus supporting files, versioned beside the tools they describe |

A prompt waits for a person to remember it exists; a skill is offered to the model, which loads it when the job calls for it.

## Every feature: which primitive, and why

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model must decide when to look, and it cannot read resources on its own |
| `get_note` | Tool | Same text as `resources/read`, but only the host can trigger that |
| `create_note` | Tool | It writes; resources are read-only and prompts have no side effects |
| `delete_note` | Tool | A destructive write (`destructiveHint: true`) |
| `note://{id}` | Resource | Fixed data at a stable address, attached as context |
| `summarize_notes` | Prompt | A named template the person starts from a menu |
| `notifications/resources/list_changed` | Not a primitive | Part of the resources capability: a hint to re-list |

What I would move:

- **`summarize_notes` → a skill in step 10.** It is the weakest primitive here: it needs a client that shows prompts, and the model cannot start it mid-task. As a skill the model would pick it up when someone asks for a summary. I kept the prompt for now because it is the clearest way to see user control.
- **Keep `get_note` and `list_notes` as tools.** They overlap with the resource, but the resource is application-controlled: a client that does not attach notes would leave the model blind. The tool is the portable route.
- **Do not move a tool to a resource.** A read-only tool still has to be reachable by the model; as a resource it would disappear from the model's reach.
- **`delete_note` needs authority, not a new primitive:** an elicitation confirmation in step 16, so a person approves the deletion.

## Choices and limits

- A tool is chosen by the model, a resource by the app or user, and a prompt by the user.
- The server is still open to anyone with the URL, because sign-in comes in step 4.
- The model can add details to a note that I never said, so descriptions and prompts need to be tight.

## Practice

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B

## Reflection

**What I learned:** the same notes can be exposed in three ways. A tool is picked by the model, a resource is attached by the user or app, and a prompt is a reusable instruction the user starts on purpose.

**What was hard and how I got past it:** telling which note each screenshot showed, because the attached note and the "meeting" prompt returned different notes. I checked the note ID in each screenshot to see they were different notes. ChatGPT also showed its own memory in earlier tests, which I got past by turning Memory off and asking it to use the connector explicitly.

**What I will learn next on my own:** sign-in and protecting the server in step 4, so only the right person can read their own notes.
