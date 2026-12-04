# Step 00: Readiness Check

Done when: all seven checks pass and step-00-done is tagged and pushed to my fork.

## Tool versions

- Node.js v24.19.0
- npm 11.17.0
- Git 2.55.0.windows.3
- Wrangler 4.169.1 (via npx)

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes: committed, tagged `step-00-done` and pushed to my fork in GitHub Desktop | - |
| 2. The terminal | Yes | Nothing read |
| 3. Reading TypeScript | Yes | Nothing read |
| 4. HTTP, JSON and APIs | Yes | Nothing read |
| 5. SQL basics | Yes | Nothing read |
| 6. Keeping secrets safe | Yes | Nothing read |
| 7. Working with Claude in a Claude project | Yes, after reading and retesting | 12.1, 12.3, 12.6, 12.8, 16.1 |

## Check 2: why the variable disappears

`STOCKROOM_ENV` is set only in the terminal session where I ran the command. A new terminal window starts a new session, so the variable is not inherited and `echo` prints nothing.

## Setup changes I made

- Turned off three connectors for this Claude session.

## Reflection

What I learned: an environment variable in PowerShell lasts only for that terminal session, and a git tag is a fixed name for one commit.
What was hard: setting up the Claude project so it never commits or pushes, and knowing what it can really reach; reading 12.1, 12.3, 12.6, 12.8 and 16.1 and then retesting got me past it.
What I will learn next on my own: how to build, deploy and test a minimal remote MCP server on Cloudflare Workers in Step 01.
