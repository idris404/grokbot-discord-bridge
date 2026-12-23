# Route Discord messages to multiple routines

Copy [the single-bot JSON example](../bots.config.example.json) to
`bots.config.json`. Keep your Discord bot token in `DISCORD_BOT_TOKEN` and
define a separate webhook credential for each routine in `.env` as needed.

For example, replace the `routing` and `bots` sections with the following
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

Start with `npm run build` and `npm start` from the repository root.
