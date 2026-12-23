# First end-to-end test on macOS

> This test describes the original PR #3 integration. For the current payload and tool list, see [routine prompt v3](CONFIGURATION.md#routine-prompt-v3) and [manual setup](MANUAL-SETUP.md).

PR #3 wires Discord Gateway, the routine webhook adapter, and the MCP HTTP server into one process. The live test needs an installed Discord bot, a routine webhook you provide, and an MCP client that can call the bridge with a Bearer header. The routine must call an MCP tool to send a Discord reply. The bridge checks the webhook's HTTP status and discards its response body.

The built composition root has been exercised on loopback with a fake Discord Gateway, a local HTTP webhook receiver, and an MCP SDK client. Live Discord, Grok Bot, and Cloudflare were outside that test.

## Install

Use Node 24 or later. Use a test guild and channel with synthetic messages.

```sh
git fetch origin
git checkout feat/webhook-routine-gateway
git pull --ff-only origin feat/webhook-routine-gateway
node --version
npm ci
npm run build
```

In Discord, enable **Message Content Intent** on the application's Bot page. Install the bot in the test guild and grant it **View Channel**, **Read Message History**, **Send Messages**, **Create Public Threads**, and **Send Messages in Threads** in the test channel. Grant **Add Reactions** to exercise `discord_react`. The application ID is used when setting up the Discord installation. The bridge reads its bot identity from the logged-in Discord client, so the launch has no app-ID setting. Copy guild, channel, role, and DM user IDs using Discord Developer Mode. Guild, channel, role, and user IDs go in the JSON file as strings.

## Configure the bridge

Create `.env` from `.env.example` if you do not already have a local file. Replace the placeholders locally and keep the file out of Git.

| Key | Example | Purpose |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | `replace-with-discord-bot-token` | Required Discord Bot token. |
| `BOTS_CONFIG_PATH` | `bots.config.json` | Path to the bots JSON, relative to the working directory unless absolute. Defaults to `bots.config.json`. |
| `ROUTINE_WEBHOOK_SECRET` | `replace-with-webhook-token` | Required for the sample's Bearer webhook auth. The key must match `bots.primary.webhook.auth.tokenEnv`. Custom header auth also uses `tokenEnv`; HMAC auth uses the variable named by `secretEnv`. |
| `MCP_HOST` | `127.0.0.1` | Listener bind address. Defaults to loopback. |
| `MCP_PORT` | `3030` | Listener TCP port. Defaults to `3030`. |
| `MCP_BEARER_TOKEN` | `replace-with-a-long-random-mcp-token` | Required independent MCP secret. Use 32 or more characters, for example a locally generated hex string. |
| `MCP_ALLOWED_IPS` | Omit for the first tunnel test | Optional comma-separated exact TCP peer IPs. The bridge ignores forwarded IP headers and sees the local tunnel process as its peer. Omit the line entirely to disable this filter. |
| `MCP_ALLOWED_ORIGINS` | Omit if the connector sends no Origin | Optional comma-separated exact origins such as `https://example.invalid`, with no trailing slash. If a client sends `Origin`, the value must be listed or the request gets 403. Omit an unused key. |

Save the following as `bots.config.json` for one routine. Replace the fake guild, channel, and role IDs, and paste the HTTPS routine webhook URL supplied by your Grok Bot configuration. The URL shown below is a placeholder. Remove `roleIds` to allow every participant in the configured channel for this test, or keep it and give the test account the listed role. An empty role list denies all guild senders. Add explicit user IDs to `dmUserIds` only if you also want to test DMs.

```json
{
  "allowlist": {
    "dmUserIds": [],
    "guilds": {
      "100000000000000002": {
        "channelIds": ["100000000000000003"],
        "roleIds": ["100000000000000004"]
      }
    }
  },
  "historyLimit": 10,
  "userCooldownMs": 3000,
  "routing": {
    "channels": { "100000000000000003": "primary" },
    "roles": {},
    "defaultBotId": "primary"
  },
  "bots": {
    "primary": {
      "routineId": "primary-routine",
      "webhook": {
        "url": "https://example.invalid/replace-with-routine-webhook",
        "auth": { "type": "bearer", "tokenEnv": "ROUTINE_WEBHOOK_SECRET" },
        "payload": {
          "message": "message",
          "context": "history",
          "conversation": "conversation",
          "messageFormat": "object"
        },
        "timeoutMs": 10000,
        "maxRetries": 2,
        "initialRetryDelayMs": 250,
        "maxRetryDelayMs": 10000
      }
    }
  }
}
```

`historyLimit` allows 0–99 prior messages and applies to guild mentions. `userCooldownMs` defaults to 3000. Channel routes take precedence over role routes, then the default. Use a shared `routineId` for bot entries that trigger the same routine so their attempts share the hourly limit. When omitted, the bot ID doubles as the routine ID. For auth, choose the mode the destination actually expects. The other accepted forms are `{"type":"none"}`, `{"type":"header","name":"X-Routine-Secret","tokenEnv":"ROUTINE_WEBHOOK_SECRET"}`, and `{"type":"hmac-sha256","secretEnv":"ROUTINE_WEBHOOK_SECRET"}`.

## Start the bridge and tunnel

From the repository root, start the bridge. `npm start` loads `.env` when present.

```sh
npm start
```

The HTTP listener starts after Discord Gateway becomes ready. From a second terminal, check the default endpoint.

```sh
curl -fsS http://127.0.0.1:3030/healthz
```

Expect `{"ok":true}`. This confirms the local listener is serving. Set the ngrok token and assigned dev domain in `.env`, then start ngrok in a second terminal. The [tunnel guide](TUNNELS.md) also covers Tailscale Funnel.

```sh
npm run tunnel:ngrok
```

Use the printed HTTPS origin, without `/mcp`, as `<tunnel-url>`. If you changed `MCP_PORT`, use the new port in the health check and set `PORT` when launching the tunnel. `/healthz` is public and `/mcp` requires the MCP token. Use a dedicated test token and stop the tunnel when finished.

## Configure the Grok Bot routine and MCP connector

Point the bridge at the routine's actual webhook URL. Its POST contains `Content-Type: application/json` and an `Idempotency-Key` containing the hex SHA-256 digest of `JSON.stringify([conversation.key, message.id])`. The bridge adds one auth mode as configured.

| Webhook auth | Additional header |
| --- | --- |
| `bearer` | `Authorization: Bearer <webhook-secret>` |
| `header` | `<configured-name>: <webhook-secret>` |
| `hmac-sha256` | `X-Grok-Signature: <hex HMAC-SHA256 of the exact JSON request body>` |
| `none` | No auth header added by the bridge. |

The JSON below is the shape for the sample's field names and object format. `createdAt` uses Unix epoch milliseconds. `history` is an array of the same four-field message object, excluding the current message. For a DM, the target instead is `{"kind":"dm","channelId":"<dm-channel-id>","userId":"<recipient-user-id>"}` and `history` is empty. The `parentChannelId` is optional on guild targets and is present for a thread with a known parent. Pass the JSON-encoded conversation key through unchanged. The sample uses the default `"inline"` reply mode. Set `bots.primary.replyMode` to `"thread"` to opt into thread creation. If you configure `payload.messageFormat` as `text`, the message field is just the original message content string. The three top-level property names are taken from `payload.message`, `payload.context`, and `payload.conversation`.

```json
{
  "message": {
    "id": "<trigger-message-id>",
    "authorId": "<discord-user-id>",
    "content": "<original Discord message including the mention>",
    "createdAt": 1760000000000
  },
  "history": [
    {
      "id": "<prior-message-id>",
      "authorId": "<prior-author-id>",
      "content": "<prior message content>",
      "createdAt": 1759999999000
    }
  ],
  "conversation": {
    "key": "[\"<source-channel-id>\",\"<discord-user-id>\",\"primary\",\"inline\"]",
    "botId": "primary",
    "userId": "<discord-user-id>",
    "target": {
      "kind": "guild",
      "channelId": "<test-channel-id>",
      "guildId": "<test-guild-id>",
      "replyToMessageId": "<trigger-message-id>"
    }
  }
}
```

In a Grok Bot connector that supports custom request headers, choose **Streamable HTTP**, set the URL to `<tunnel-url>/mcp`, and set the header `Authorization: Bearer <MCP_BEARER_TOKEN>`. This uses the bridge's MCP token, which is independent of the routine webhook secret. The MCP server accepts JSON-RPC POST and exposes no GET event stream or OAuth flow. The exact tools are:

| Tool | Inputs |
| --- | --- |
| `discord_reply` | `channelId`, `content`, and at least one of `conversationKey`, `replyToMessageId`, or legacy `messageId`. |
| `discord_send` | `channelId`, `content`, optional `conversationKey`. |
| `discord_typing` | `channelId`, optional `conversationKey`. |
| `discord_history` | `channelId`, optional `limit` (integer 1–100, default 10), optional `conversationKey`. |
| `discord_react` | `channelId`, `messageId`, `emoji`, optional `conversationKey`. |

For every tool in a role-restricted guild, supply the matching conversation key so the bridge can recheck the user's current roles. Keep all Discord IDs as strings. For the smoke test, configure the routine to call `discord_reply` with `channelId = conversation.target.channelId`, `conversationKey = conversation.key`, and `content` set to the reply. Pass `conversation.target.replyToMessageId` as `replyToMessageId` when present. A message reference must be usable in the destination channel. The bridge chunks reply contents into messages of up to 2,000 characters.

## Run the first smoke test

1. Confirm `/healthz` locally and configure the connector with the active tunnel URL. Check that the connector lists the five tools.
2. As the allowed user in the test channel, type a real mention such as `@YourBot Reply with smoke-test OK`. Allow at least 3 seconds between attempts with the sample cooldown.
3. Look for an initial typing indicator in the source channel. Guild messages without a real mention are ignored.
4. In the routine's run view, check that it received the POST with the fields above. The routine must accept the request with a 2xx status. An HTTP success alone does not post a Discord message.
5. Check that the routine called `discord_reply` with the channel ID, conversation key, and triggering message ID. Look for `smoke-test OK` as a Discord reply to the mention in the same channel. An MCP 401 points to the Bearer header or token. An MCP 403 points to the HTTP Origin or peer IP filters. A tool-level destination denial points to the Discord allowlists or mismatched conversation details.
6. Stop the bridge and ngrok with Ctrl-C when finished. If you used background Funnel, follow the [shutdown command](TUNNELS.md#tailscale-funnel).

PR #3 keeps conversations, rate limits, and dispatch queues in process memory. Restarting clears that state. It has no SQLite persistence, `/new` command, reminder scheduler, or automatic fallback reply from the webhook response. Outbound MCP tools deny private threads. Verify the live Grok Bot connector's compatibility during the smoke test, including Bearer headers and stateless Streamable HTTP. Only configured routine URLs are called.
