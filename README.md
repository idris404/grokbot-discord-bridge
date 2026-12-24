# Grok Bot Discord Bridge

A self-hosted bridge that connects Discord conversations to your Grok Bot routines.

## Start in 30 seconds

Paste this prompt into the Grok Bot that will own the routine. Use an always-on machine with Node 24 or later and access to this repository.

```text
Help me connect Grok Bot to Discord using idris404/grokbot-discord-bridge.
Verify each step before continuing.

1. On my chosen always-on host, use an authorized checkout and Node 24+.
   Pause if you lack access. Run npm ci and npm run build. Offer: "I can create
   the Discord app for you in my browser if you sign in to Discord".
   If I agree, open https://discord.com/developers/applications in your
   own browser. Choose New Application, ensure it has a bot user and
   Guild Install is enabled, then enable and save Message Content Intent
   on the Bot page under Privileged Gateway Intents.
   Hand me browser control only for sign-in, 2FA, or captcha/anti-bot
   checks. Never ask for, read, type, or store my password or 2FA codes.
   Resume after I confirm. If you lack a browser, Discord blocks automation,
   a check fails, or I prefer manual setup, use docs/MANUAL-SETUP.md. Have me
   create the app and enter the token privately in the manual flow.
   Reset the new bot's token if needed and copy it straight to DISCORD_BOT_TOKEN
   in the bridge host's mode-600 .env (without echo or via the hidden init
   wizard prompt) or your vault/secret store. Keep it out of chat, command
   arguments, output, logs, and screenshots. Never dump .env. If you cannot
   transfer it privately, have me enter it. Reset a deployed token only if I
   intend to rotate it.

2. Run node dist/main/cli.js init --non-interactive --json. Add --update if
   .env exists. If using a vault, supply DISCORD_BOT_TOKEN privately to init.
   Ask for guild or channel IDs as needed. Use --all-channels only with my
   approval. Reuse the invite URL from invite_required, or generate it with
   node dist/main/cli.js invite-url <appId>. It requests "bot applications.commands"
   and only View Channel, Read Message History, Send Messages, Create Public
   Threads, Send Messages in Threads, Add Reactions, and Attach Files.
   Either of us can open it. Wait for me to authorize the install in my
   chosen server, then rerun init.
   Keep the v3 routinePrompt. The mcpUrl field is only for remote HTTP setup.

3. Request a webhook-triggered routine owned by this Grok Bot using
   routinePrompt verbatim. Pause for my approval if prompted. Have me copy
   its URL and Bearer key from the routine's Webhook section into private
   ROUTINE_WEBHOOK_URL and ROUTINE_WEBHOOK_SECRET settings. Never read or
   print secrets, dump .env, or send a test POST.

4. Default to stdio when your box can run Node on the bridge host.
   Check node dist/main/cli.js --help lists mcp-stdio. Keep one daemon
   running with npm run up. Verify http://127.0.0.1:3030/healthz from
   the box, adjusting for MCP_PORT. No tunnel or public URL is needed.

5. Add a stdio MCP connector using the actual absolute checkout path:
   command "node", args ["<absolute path>/dist/main/cli.js", "mcp-stdio"],
   execution_target "box". Run from the bridge directory so the proxy
   loads .env. If the working directory differs, prepend the argument
   "--env-file=<absolute path>/.env" before the script path. Never put
   token values in arguments. Pause for my approval if prompted.

   If the box cannot reach the local daemon or I need separate 24/7
   hosting, ask before exposing HTTPS or provisioning a paid service.
   Use ngrok or Tailscale Funnel (docs/TUNNELS.md) with the running
   bridge, or Railway (docs/DEPLOY.md). Use Streamable HTTP at the
   public origin plus /mcp. Have me enter MCP_BEARER_TOKEN privately
   in Authorization, raw or prefixed with Bearer. Set PUBLIC_BASE_URL
   for doctor only on this path.

6. Run node dist/main/cli.js doctor on the bridge host or inside the hosted
   service. Resolve failures and verify the saved connector lists discord_reply.
   Have me DM the bot and privately confirm the pairing code and account.
   Use discord_approve_pairing only for that code,
   then have me send a second DM to verify delivery. If pairing is unavailable,
   test with an allowlisted server mention.

Report what you verified. Leave Discord sign-in, 2FA, captcha checks,
server install authorization, approval cards, and the first DM to me.
```

1. Let Grok Bot create the app in its browser. Sign in or clear Discord checks when prompted, then authorize the install in your server. You can also choose manual setup.
2. Approve routine creation, then copy its webhook URL and key into the bridge's private configuration.
3. Approve the MCP connector, DM the Discord bot, and confirm the pairing code so Grok Bot can approve it.

## What it does

- Routes Discord mentions, DMs, and slash commands to configured Grok Bot routines, with per-server, channel, role, and DM allowlists.
- Supports inline replies, threads, short message lists, typing, reminders, file uploads, and reactions.
- Uses SQLite to retain conversation mappings and DM approvals across restarts.

## Go further

Use stdio on the same machine. For a remote connector, use ngrok or Tailscale Funnel, or host the bridge on Railway or Fly.io for 24/7 availability.

**Deploy on Railway (paid)** · Button placeholder until public launch. [Railway template specification](docs/DEPLOY.md#deploy-on-railway-template-and-button-paid-usage-based-option).

| Guide | Covers |
| --- | --- |
| [Grok Bot install](GROKBOT-INSTALL.md) | One-prompt Grok Bot setup, vault links, and verification status |
| [Manual setup](docs/MANUAL-SETUP.md) | Discord installation, bridge startup, MCP, and DM pairing |
| [Tunnels](docs/TUNNELS.md) | Stable public HTTPS with ngrok, Tailscale, or Cloudflare |
| [Deployment](docs/DEPLOY.md) | Container images, Railway, and Fly.io |
| [Configuration](docs/CONFIGURATION.md) | Environment, JSON, and routine webhook reference |
| [Multiple bots](docs/MULTI-BOT.md) | Routing and fallback configuration |
| [Architecture](docs/ARCHITECTURE.md) | Data flow, layers, and roadmap |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Diagnostics, limits, and caveats |

Unofficial community project, not affiliated with xAI. [MIT license](LICENSE).
