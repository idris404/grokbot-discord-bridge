# Architecture

## Architecture A

```mermaid
flowchart LR
    A["Discord Gateway"] -->|Mention, DM, slash command| B["Bridge inbound handler"]
    B -->|HTTPS POST| C["Grok Bot Routine Webhook"]
    C -->|Routine calls a tool| D["Bridge Streamable HTTP MCP Server"]
    D -->|Authorized message, file, history, typing, reaction| E["Discord REST"]
    B --- F[("Local SQLite")]
    D --- F
```

A webhook request triggers the routine. The Discord reply is a separate MCP tool call. The bridge uses the webhook's HTTP status to decide whether dispatch succeeded and discards the response body.

### Clean Architecture

| Layer | Responsibility |
| --- | --- |
| [`src/domain`](../src/domain) | Pure TypeScript entities and policies, including allowlists, routing, attachment validation, chunking, and rate limits. |
| [`src/application`](../src/application) | Use cases and ports, including inbound routing, slash commands, authorized outbound actions, and routine dispatch. |
| [`src/adapters`](../src/adapters) | Discord Gateway and REST, the webhook client, Hono and MCP SDK server, Zod configuration, and SQLite. |
| [`src/main`](../src/main) | Composition root and executable entry points. |

CI runs ESLint's `no-restricted-imports` rules on the domain and application layers. Domain code stays within the domain, and application code uses its own ports and the domain. Use-case tests exercise fake ports.

### What the bridge supports

- Guild mentions collect recent context, show typing, and reply in the same channel by default. Mentions in existing threads stay in those threads. Allowlisted DM users can write directly without a mention, and unapproved DM senders receive a rate-limited 10-minute pairing code that the bridge owner can approve via MCP.
- `/ask` submits prompts, `/remind` records and hands off a reminder request, `/new` rotates the upstream conversation ID, and `/status` shows local readiness, route, conversation ID, and remaining attempt budgets.
- SQLite keeps conversation mappings, reminder metadata, pending DM pairing codes, and approved DM users across restarts. `/new` keeps the Discord destination and MCP key stable while subsequent prompts omit history from before the reset.
- The routine can reply, send a proactive DM or channel message, fetch history, show typing, react, upload a file, or approve a DM pairing code through MCP.

## Roadmap (Post-MVP)

See [docs/ROADMAP.md](ROADMAP.md) for post-MVP explorations (not built):

- **P2 — Local `stdio` MCP on the host box to drop the public tunnel (exploration, not built).** Investigate running MCP over local `stdio` / IPC when an agent runtime shares the bridge machine, while keeping Streamable HTTP for hosted remote Grok Bot routines.
- **Join Discord voice channels (not built).** The current MVP handles Discord text channels, threads, and DMs.

See [DEMO.md](../DEMO.md) for the 20-second walkthrough, [NOTES.md](../NOTES.md) for design and verification, and the [PR #3 test guide](E2E-TEST.md) for that earlier branch's payload and setup.
