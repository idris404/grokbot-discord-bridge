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

## Slash commands

- `/ask prompt:<text> [bot:<name>]` sends a request to the selected or resolved
  bot. In a server, the response goes to the conversation's thread through MCP.
- `/remind when:<text> message:<text> [bot:<name>]` records a reminder and sends
  it to the routine. Use a relative time such as `in 10 minutes` or `2h`, or a
  future ISO timestamp with an explicit offset. The JSON includes `reminder`
  inside the configured conversation field. Its fields are `id`, `routineId`,
  `userId`, `conversationKey`, `dueAt` (Unix milliseconds), and `content`. The
  routine must schedule the reminder and later call `discord_send` with
  `conversation.target.channelId`, `conversation.key` as `conversationKey`,
  and the reminder content. A webhook acceptance does not confirm scheduling.
- `/new` rotates the conversation ID while preserving the Discord destination.
- `/status` shows local bridge readiness, the bot route, the conversation ID,
  and remaining routine and global dispatch attempts in the rolling hour.
  It does not probe Grok Bot.

The bridge registers these commands on startup. To register them separately,
supply `DISCORD_APPLICATION_ID` and `DISCORD_BOT_TOKEN` in your environment
and run `npm run register-commands`. To print a server install URL, run
`npm run invite-url -- <application-id>` or supply `DISCORD_APPLICATION_ID`.
The invite uses the `bot` and `applications.commands` scopes with permissions
for the bridge's channel, thread, history, and reaction operations.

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
