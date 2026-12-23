# Grok Bot Discord Bridge

An unofficial, self-hosted community bridge for connecting Grok Bot to Discord. This project has no affiliation with xAI, SpaceXSI, or Grok.

## Architecture

- `src/domain` defines entities and value objects in dependency-free TypeScript.
- `src/application` defines use cases and ports, using domain types to describe the behavior the bridge needs.
- `src/adapters` implements those ports for Discord, MCP, HTTP, and storage.
- `src/main` is the composition root that wires the application and adapters together.

CI runs ESLint's `no-restricted-imports` rules to keep framework and infrastructure imports out of the domain and application layers and to enforce the direction of dependencies.

This repository starts with the skeleton. Feature modules will land through stacked pull requests.

## Local setup

Use Node 22.13 or later on the Node 22 line. Copy `bots.config.example.json` to
`bots.config.json`, replace the example IDs, and set `DISCORD_BOT_TOKEN` in your
environment. Enable Message Content for the Discord bot and grant it access to
the configured channels, including permissions to read history, send messages,
and create and write in threads.

```sh
npm ci
npm run build
npm start
```

Guild messages require an explicit bot mention in an allowed channel. If a
guild specifies role IDs, the sender must have one of those roles. DMs require
an allowed user ID. Channel routes take precedence over role routes, followed
by the default bot. Conversation mappings persist in SQLite.

## MCP server

Set `MCP_BEARER_TOKEN` to a separate random secret of at least 32 characters.
The listener defaults to `127.0.0.1:3030`. It serves `GET /healthz` and stateless
Streamable HTTP at `POST /mcp`, which requires the bearer token. For remote
clients, put the listener behind HTTPS. `MCP_ALLOWED_IPS` accepts a
comma-separated list of exact socket peer addresses. Behind a reverse proxy,
apply client IP restrictions at the proxy. The bridge checks the actual peer
address and ignores forwarded address headers. Requests that supply an
`Origin` header must match `MCP_ALLOWED_ORIGINS`.

The Discord tools accept a channel ID. For guilds with role restrictions, supply
the matching inbound conversation key so the bridge can recheck the user's
current Discord roles. Outbound tools deny private threads.

## Conversation storage

`SQLITE_PATH` defaults to `./data/bridge.sqlite`. The bridge creates the parent
directory and migrates the database on startup. Use `:memory:` for a disposable
run. The Discord `/new` command rotates the active conversation ID for the
requesting user's current bot route. The Discord destination and stored reminder
metadata stay attached, and later inbound requests omit context from before the
reset. Use `conversation.conversationId` for the routine's upstream session
and keep passing `conversation.key` to MCP as `conversationKey`. Reminder
scheduling is still pending.

## Routine webhooks

Replace the example URLs with the routine webhook URLs supplied by your Grok
Bot configuration. Each bot defines JSON field names for its message, history,
and conversation. Set `payload.messageFormat` to `text` to send just the message
text in that field.

Supported auth types are `none`, `bearer`, `header`, and `hmac-sha256`. Keep
credentials in the environment and configure their variable names with
`tokenEnv` or `secretEnv`. Header auth takes a custom header `name`. HMAC auth
sends the hex SHA-256 HMAC of the request body in `X-Grok-Signature`.

Dispatch serializes requests per destination and counts attempts, including
retries, against 200 per routine and 300 globally in a rolling hour. Set the
same `routineId` for routes that use the same routine. The per-user cooldown is
3 seconds by default. These limits apply within one running bridge process.
Retries are bounded and apply to HTTP 429 and 5xx. Each attempt for the same
message has the same `Idempotency-Key`. Whether the recipient deduplicates
those attempts depends on its webhook implementation.
