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
   Keep the routinePrompt and connector details from the JSON result.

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

Report what you verified. Leave Discord sign-in, 2FA, captcha checks,
server install authorization, approval cards, and the first DM to me.
```

The browser-driven setup is still awaiting end-to-end verification. Discord
may show anti-bot checks. [Manual setup](docs/MANUAL-SETUP.md) is available
without browser automation. See also [Agent-assisted setup](AGENT-SETUP.md)
and the [deployment guide](docs/DEPLOY.md).

Discord prohibits collecting users' login credentials. [Discord Developer Policy](https://support-dev.discord.com/hc/en-us/articles/8563934450327-Discord-Developer-Policy)

DM pairing requires a bridge version that provides the approval tool.
