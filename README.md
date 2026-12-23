# Grok Bot Discord Bridge

A self-hosted bridge that connects Discord conversations to your Grok Bot routines.

## Start in 30 seconds

Paste this prompt into the Grok Bot that will own the routine. Use an always-on machine with Node 24 or later and access to this repository.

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

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application and enable **Message Content Intent**. Enter the bot token privately on the bridge host and open the generated invite link to install the bot.
2. Approve routine creation, then copy its webhook URL and key into the bridge's private configuration.
3. Approve the MCP connector, DM the Discord bot, and confirm the pairing code so Grok Bot can approve it.

## What it does

- Routes Discord mentions, DMs, and slash commands to configured Grok Bot routines, with per-server, channel, role, and DM allowlists.
- Supports inline replies, threads, short message lists, typing, reminders, file uploads, and reactions.
- Uses SQLite to retain conversation mappings and DM approvals across restarts.

## Go further

Run locally with a free stable tunnel or use a paid hosting option such as Railway or Fly.io.

**Deploy on Railway (paid)** · Button placeholder until public launch. [Railway template specification](docs/DEPLOY.md#deploy-on-railway-template-and-button-paid-usage-based-option).

| Guide | Covers |
| --- | --- |
| [Manual setup](docs/MANUAL-SETUP.md) | Discord installation, bridge startup, MCP, and DM pairing |
| [Tunnels](docs/TUNNELS.md) | Stable public HTTPS with ngrok, Tailscale, or Cloudflare |
| [Deployment](docs/DEPLOY.md) | Container images, Railway, and Fly.io |
| [Configuration](docs/CONFIGURATION.md) | Environment, JSON, and routine webhook reference |
| [Multiple bots](docs/MULTI-BOT.md) | Routing and fallback configuration |
| [Architecture](docs/ARCHITECTURE.md) | Data flow, layers, and roadmap |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Diagnostics, limits, and caveats |

Unofficial community project, not affiliated with xAI. [MIT license](LICENSE).
