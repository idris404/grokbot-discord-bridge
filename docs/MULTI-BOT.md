# Route Discord messages to multiple routines

Copy [the single-bot JSON example](../bots.config.example.json) to
`bots.config.json`. Keep your Discord bot token in `DISCORD_BOT_TOKEN` and
define a separate webhook credential for each routine in `.env` as needed.

Use the [complete fallback example](bots.config.fallback.example.json), or replace the `routing` and `bots` sections with the following
configuration fragment. Replace the sample IDs and URLs with your own values,
and set `SUPPORT_WEBHOOK_SECRET` in addition to `ROUTINE_WEBHOOK_SECRET`.

```json
{
  "routing": {
    "channels": { "100000000000000003": "primary" },
    "roles": { "100000000000000004": "support" },
    "defaultBotId": "primary"
  },
  "bots": {
    "primary": {
      "fallbackBotId": "support",
      "webhook": {
        "url": "https://example.invalid/primary",
        "auth": { "type": "bearer", "tokenEnv": "ROUTINE_WEBHOOK_SECRET" },
        "payload": { "message": "message", "context": "history", "conversation": "conversation" }
      }
    },
    "support": {
      "webhook": {
        "url": "https://example.invalid/support",
        "auth": { "type": "bearer", "tokenEnv": "SUPPORT_WEBHOOK_SECRET" },
        "payload": { "message": "message", "context": "history", "conversation": "conversation" }
      }
    }
  }
}
```

List the relevant `channelIds` in each `allowlist.guilds` entry. To allow every
channel and thread in a guild, use `"channelIds": "*"` or omit `channelIds`.
For a new conversation,
`/ask bot:<name>` takes precedence over channel routes, then role routes, then
the default. In this example, the channel route wins in the listed channel.
The support role can select the support routine in other allowlisted channels
that have no channel route. A role route grants no Discord access by itself.
To restrict which roles can use a guild, add its optional `roleIds` allowlist.
An empty `roleIds` list denies all guild senders.

### Conversation bindings

Routed conversations follow the current default or channel route on their
next message. An explicit bot choice or a winning role route stays bound for
that user and destination while the bot remains configured. This applies to
threads, inline channel conversations, and DMs. A removed bot's binding falls
back to current routing. When a mapping changes bots, the bridge keeps its
Discord key and destination and starts a fresh upstream session for the new bot.

SQLite migration v3 adds `conversations.binding_mode` and defaults legacy rows
to routed. Migration v4 adds `conversation_exchanges` for webhook recaps. A
bot change starts a fresh recap when the mapping is rebound. Back up the
database before upgrading if you may need to roll back. Older binaries reject
newer schema versions, so a rollback requires a pre-upgrade backup or a
compatible database downgrade.

### Optional webhook fallback

Set `bots.<primary>.fallbackBotId` to the ID of a different bot in the same
config. After the primary's webhook attempts end in a network error, timeout,
or non-2xx response, the bridge tries that destination once if the attempt
budget allows. The fallback uses its own URL, credentials, and timeout. It
receives the original serialized payload and idempotency key, so configure its
routine to understand the primary's payload mapping. The stored conversation,
bot ID, and Discord reply target stay the same.

The fallback's retry and fallback settings do not apply to this attempt.
If both deliveries fail, the bridge surfaces the primary failure. A webhook
can accept a request before a timeout or transport error is visible to the
bridge. Have both routines deduplicate using the shared `Idempotency-Key` if
duplicate replies or side effects would matter.

Start with `npm run build` and `npm start` from the repository root.
