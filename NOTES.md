# Implementation and verification notes

## Architecture decisions

- **Architecture A.** The Discord Gateway receives inbound messages and commands. The bridge authorizes and routes them, then posts JSON to the selected routine webhook. The routine calls the bridge's stateless Streamable HTTP MCP endpoint for outbound Discord REST operations. A webhook response body is discarded.
- **Port boundaries.** Domain policies are pure TypeScript. Application use cases share ports for Discord operations, routine dispatch, storage, and time. CI enforces inward imports with ESLint and exercises those ports using fakes.
- **Routing and authorization.** An explicit bot choice is validated against the configured bots. For new conversations, channel mappings precede role and default mappings. An unambiguous existing thread can retain its bot. Guild, parent-channel, role, and DM allowlists fail closed. Outbound tools resolve their Discord destination, recheck current roles when required, and deny private threads.
- **Persistent mapping and reset.** SQLite stores the bridge conversation key, Discord destination, upstream conversation ID, and reminder metadata. Migrations run at startup. The `/new` command rotates the upstream ID while keeping the bridge key and destination stable. Subsequent inbound prompts omit pre-reset context.
- **Reminder handoff.** The application saves reminder metadata before dispatch and includes `conversation.reminder` in the webhook payload. The configured routine owns scheduling and calls `discord_send` at delivery time. A successful dispatch alone cannot establish that the reminder was scheduled.
- **MCP and deployment.** MCP accepts authenticated JSON-RPC POST requests and validates supplied Origins. Optional IP checks use the socket peer. The Compose bridge binds host loopback, runs as a non-root user, and mounts persistent SQLite storage. Quick and named Cloudflare tunnels are separate profiles.

## Webhook contract and assumptions

The operator provides each endpoint and its expected auth and payload contract. The primary mapping in the examples uses `message`, `history`, and `conversation` at the top level, and the optional attachments field is configurable. See the [request example, auth headers, and routine prompt](docs/CONFIGURATION.md#3-configure-the-grok-bot-routine-webhook).

The bridge supports no auth, Bearer, a custom secret header, and HMAC-SHA256 over the exact request body. It does not follow redirects. Every attempt shares the same idempotency key for the conversation and trigger message. It retries only HTTP 429 and 5xx within the configured budget. Receiver-side deduplication depends on the routine.

The process limits dispatches to 200 attempts per routine per rolling hour and 300 attempts globally. Retries consume budget. The per-user cooldown and destination queue are process-local. Recurring or distributed rate-limit coordination is outside this stack.

## Known limitations

- Routine execution and delivery are asynchronous. The 20-second demo is a recording plan after rehearsal. No live Grok Bot, Discord, or Cloudflare run was verified here.
- Native Grok Bot preview access and compatibility were not verified. The connector must support stateless Streamable HTTP POST with a Bearer header. The bridge does not implement OAuth or a GET event stream.
- Discord CDN links can expire. Only validated metadata is sent to the routine. MCP uploads are limited to one file of 1 byte to 8 MiB per tool call.
- **Join Discord voice channels** is deferred to post-MVP. The bridge currently serves text channels, threads, and DMs.

## File inventory

| File or directory | Purpose |
| --- | --- |
| [`src/domain`](src/domain) | Conversation, message, reminder, and attachment types plus access, routing, chunking, and rate policies. |
| [`src/application`](src/application) | Ports and use cases for inbound requests, slash commands, rotation, outbound actions, and routine dispatch. |
| [`src/adapters`](src/adapters) | Discord, MCP, webhook, config, SQLite, and in-memory implementations. |
| [`src/main`](src/main) | Composition root, runtime, command registration, and invite URL entry points. |
| [`tests`](tests) | Policy and use-case tests, mocked Discord tests, SQLite integration tests, and loopback MCP and webhook checks. |
| [`.env.example`](.env.example), [`bots.config.example.json`](bots.config.example.json) | Placeholder-only configuration. |
| [`Dockerfile`](Dockerfile), [`docker-compose.yml`](docker-compose.yml), [`.dockerignore`](.dockerignore) | Runtime image, persistent SQLite volume, and Cloudflare profiles. |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml), [`eslint.config.mjs`](eslint.config.mjs) | Application and container verification, including import boundary enforcement. |
| [`README.md`](README.md), [`DEMO.md`](DEMO.md), [`docs/E2E-TEST.md`](docs/E2E-TEST.md) | Current setup, recording walkthrough, and historical PR #3 guide. |

## Verification

The local commands below exited 0 on Node 22.24.0. Typecheck, lint, and build produced their command banners and no diagnostic lines. The whitespace check produced no output.

```text
v22.24.0

> grokbot-discord-bridge@0.1.0 typecheck
> tsc --noEmit


> grokbot-discord-bridge@0.1.0 lint
> eslint .


> grokbot-discord-bridge@0.1.0 test
> vitest run


 RUN  v4.1.12 /path/to/grokbot-discord-bridge


 Test Files  14 passed (14)
      Tests  108 passed (108)
   Start at  15:24:28
   Duration  631ms (transform 633ms, setup 0ms, import 1.99s, tests 559ms, environment 1ms)


> grokbot-discord-bridge@0.1.0 build
> tsc

$ git diff --check chore/docker-cloudflared...HEAD
```

Local Compose v5.3.0 accepted both profiles with placeholder configuration. Docker Desktop, OrbStack, and the default Docker context had no reachable daemon on the local machine. PR #7's hosted `verify` and `container` jobs passed on `72e51b0`. The container job validated Compose, built the runtime image, and opened SQLite on a mounted volume as the non-root runtime user. [PR #7 GitHub Actions run](https://github.com/idris404/grokbot-discord-bridge/actions/runs/51354638692)
