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
by the default bot. Webhook settings are validated, and dispatch is currently
a stub. Conversation state lives in memory.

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
