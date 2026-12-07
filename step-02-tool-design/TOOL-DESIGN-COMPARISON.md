# Why `create_note` gets called correctly more often than `notes`

This compares the real `create_note` in `src/index.ts` with the deliberately bad
`notes` tool in `src/bad-tool-design.ts`. The bad file is never imported, so it is
not part of the deployed server.

The claim is about **tool selection**: given a user's words, the model has to
pick the right tool and fill it correctly. The bad version loses on both counts.

## The two definitions

Bad (`src/bad-tool-design.ts`):

```ts
server.registerTool(
  "notes",
  {
    inputSchema: z.object({
      data: z.any(),
    }),
  },
  async ({ data }) => {
    await env.NOTES.put(`note:${Date.now()}`, JSON.stringify(data) ?? "null");
    return { content: [{ type: "text", text: "Done" }] };
  },
);
```

Good (`src/index.ts`, abridged):

```ts
server.registerTool(
  "create_note",
  {
    title: "Create a note",
    description:
      "Save, remember or jot down a note about a customer or a conversation. Use it whenever the user asks you to remember, record, save or jot something down; always call this tool rather than just acknowledging it. Returns the new note's ID, which get_note and delete_note need.",
    inputSchema: z.object({
      text: z.string().min(1).max(2000).describe("The note itself, up to 2000 characters. Include who, what was said and any next step."),
      kind: z.enum(["call", "meeting", "order", "follow_up", "other"]).default("other").describe("What the note records. Defaults to other."),
    }),
    outputSchema: z.object({ note: noteSchema }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ text, kind }) => { /* ... */ },
);
```

## Scorecard

| Signal | `notes` | `create_note` |
| --- | --- | --- |
| Name | Noun; could be any note operation | Verb + object; says exactly what it does |
| Description | None | Says when to use it and what it returns |
| Required fields | None | `text` is required |
| Types and limits | `any` | String, 1–2000 characters |
| Allowed values | Anything | Five named kinds, default `other` |
| Output | `"Done"` | `{ note }` with an ID |
| Errors | None; bad input is accepted silently | Actionable messages |
| Annotations | None | Write, not destructive, not idempotent |

## Why the good one wins

**1. The name carries the intent.** The model matches the user's request against
tool names and descriptions. "Save this", "remember this" and "record this" point
at a verb. `create_note` contains that verb and the object. `notes` contains only
the object, so it could plausibly be the list, read, create or delete tool. When
four operations share one vague name, the model has to guess.

**2. The description supplies the trigger.** A tool with no description leaves
the model with a name and a schema. It has to infer *when* the tool is appropriate,
and it has no sentence telling it what the tool returns or what to do next. The
good description names the user intents ("remember, record or save"), which is
exactly the vocabulary the model is matching against.

**3. The schema narrows the choice.** `data: z.any()` accepts a string, an object,
a number, or nothing. That flexibility is the problem: it gives the model no
signal about the shape of a correct call. `text` being required, typed and bounded
tells the model "this tool needs the note body", which rules it out for a request
like "what notes do I have?".

**4. The enum removes a whole class of mistakes.** A free string invites
`"phone call"`, `"Call"` or `"calls"`. An enum lists the five accepted values in
the schema the model reads, so the model can only choose a valid one. It also
makes the tool easier to describe: the values *are* the description.

**5. The output gives the model a handle.** `create_note` returns the new note's
ID, and the description says `get_note` and `delete_note` need it. That turns one
correct call into a correct follow-up. `notes` returns `"Done"`, so the model has
nothing to refer to and may guess an ID or repeat the write.

**6. Loose input fails silently.** This is the biggest difference. A bad call to
`create_note` comes back as a readable error that says which field to fix. A bad
call to `notes` succeeds, stores something malformed, and returns `"Done"`. The
model never learns it was wrong, so the user gets a bad result with no correction
signal.

**7. Annotations are the host's cue.** They do not choose the tool, but they tell
Claude and ChatGPT how to treat the call: a write with `destructiveHint: false`
versus a delete with `destructiveHint: true`. The bad tool gives the host nothing,
so it cannot distinguish a harmless save from a destructive action.

## What this comparison does not prove

Selection is empirical. This page explains the mechanism, but it does not measure
it. A good tool can still be missed if its description does not use the words real
users use, and a bad tool can still be called by luck. The way to check is to try
realistic prompts in Claude and ChatGPT and count which tool is chosen — that is
the next prompt's job, and step 17 turns it into an automated eval.

The safe conclusion: precise names, descriptions and schemas make the correct call
easier and the incorrect call harder. They do not guarantee either.
