# Set up Discord from one Grok Bot prompt

Paste the prompt below into the Grok Bot that will own the routine. Use a
computer with access to this repository and Node 24 or later. Review provider
cards yourself. Paste credentials only into secure fields or your private
terminal editor on the bridge host. [Grok Bot webhook settings](https://docs.grok.com/grok-bot/routine-triggers),
[custom MCP connectors](https://docs.grok.com/grok-bot/mcp),
[secure credential entry](https://docs.grok.com/grok-bot/vault)

```text
Help me connect Grok Bot to Discord using idris404/grokbot-discord-bridge.
Verify each step before continuing.

1. On my chosen always-on host, use an authorized checkout and Node 24+.
   Pause if you lack access. Run npm ci and npm run build. Have me create a
   Discord app, enable Message Content Intent, and set DISCORD_BOT_TOKEN
   privately in the setup environment or host .env.

2. Run node dist/main/cli.js init --non-interactive --json. Add --update if
   I used an existing .env. Ask for guild or channel IDs if needed. Use
   --all-channels only with my approval. If init returns invite_required,
   give me the invite URL, wait for me to install the app, and rerun init.
   Keep the v3 routinePrompt and connector details from the JSON result.

3. Request a webhook-triggered routine owned by this Grok Bot using
   routinePrompt verbatim. Pause for my approval if prompted. Have me copy
   its URL and Bearer key from the routine's Webhook section into private
   ROUTINE_WEBHOOK_URL and ROUTINE_WEBHOOK_SECRET settings. Never read or
   print secrets, dump .env, or send a test POST.

4. Ask me to choose local ngrok or paid Railway. For ngrok, have me set
   NGROK_AUTHTOKEN and NGROK_DOMAIN privately, then start the bridge and
   run npm run tunnel:ngrok. For Railway, follow docs/DEPLOY.md, get approval
   before provisioning, and have me enter credentials in service variables.
   Set PUBLIC_BASE_URL to the HTTPS origin or give doctor --public-url.

5. Request a Streamable HTTP MCP connector at the public origin plus /mcp.
   Pause for my approval if prompted. Have me enter MCP_BEARER_TOKEN
   directly in the Authorization header, either raw or prefixed with Bearer.

6. Run node dist/main/cli.js doctor on the bridge host or inside the hosted
   service. Resolve failures. Have me DM the bot and privately confirm the
   pairing code and account. Use discord_approve_pairing only for that code,
   then have me send a second DM to verify delivery. If pairing is unavailable,
   test with an allowlisted server mention.

Report what you verified. Leave account creation, credential entry,
Discord installation, approval cards, and the first DM to me.
```

For an existing routine, copy [routine prompt v3](docs/CONFIGURATION.md#routine-prompt-v3) after upgrading the bridge and refreshing the connector's tool list. The prompt uses display names, quoted context, short message lists and optional reactions. Replies without a mention and automatic reactions stay off by default.

For manual steps, see [Agent-assisted setup](AGENT-SETUP.md) and the
[deployment guide](docs/DEPLOY.md). DM pairing requires a bridge version
that provides the approval tool.
