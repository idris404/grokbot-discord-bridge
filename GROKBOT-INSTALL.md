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

For an existing routine, copy [routine prompt v3](docs/CONFIGURATION.md#routine-prompt-v3) after upgrading the bridge and refreshing the connector's tool list. The prompt uses display names, quoted context, short message lists and optional reactions. Replies without a mention and automatic reactions stay off by default.

Each stdio session starts a proxy that uses the daemon’s authenticated
local HTTP endpoint. Only the daemon connects to Discord. A separate box
probe reached local health from a chat and a scheduled routine. This checks
reachability only. Repository CI does not run a live Grok Bot connector.

The browser-driven setup is still awaiting end-to-end verification. Discord
may show anti-bot checks. [Manual setup](docs/MANUAL-SETUP.md) is available
without browser automation. See also [Agent-assisted setup](AGENT-SETUP.md)
and the [deployment guide](docs/DEPLOY.md).

Discord prohibits collecting users' login credentials. [Discord Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy)

DM pairing requires a bridge version that provides the approval tool.
