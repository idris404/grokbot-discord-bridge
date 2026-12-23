# Set up Discord from one Grok Bot prompt

Paste the prompt below into the Grok Bot that will own the routine. Use a
computer with access to this repository and Node 24 or later. Review provider
cards yourself. Paste credentials only into secure fields or your private
terminal editor on the bridge host. [Grok Bot webhook settings](https://docs.grok.com/grok-bot/routine-triggers),
[custom MCP connectors](https://docs.grok.com/grok-bot/mcp),
[secure credential entry](https://docs.grok.com/grok-bot/vault)

```text
Help me connect Grok Bot to Discord using idris404/grokbot-discord-bridge.
Work one step at a time and verify the result before moving on.

1. On the machine I choose to keep online, clone the repository or use my
   authorized checkout. Check Node 24+, then run npm ci and npm run build.
   Pause if you cannot access that machine or repository. Tell me to create a
   Discord application, enable and save Message Content Intent on its Bot
   page, and set DISCORD_BOT_TOKEN privately in the setup process environment
   or the host's .env. Do not ask for it in chat or print it.

2. Run node dist/main/cli.js init --non-interactive --json. If I placed the
   credential in an existing .env, add --update. If the CLI needs a guild or
   channel ID, ask me for the non-secret ID. Use --all-channels only when I
   choose guild-wide access. If the result is invite_required, show me the
   invite URL, wait for me to authorize it in my test server, and rerun init.
   Keep the routinePrompt and connector details from the JSON result.

3. Ask to create a webhook-triggered routine owned by this Grok Bot using
   routinePrompt verbatim. Pause for me to review and approve the routine card
   if prompted. Tell me to open the routine's Webhook section and paste its
   URL and Bearer key into ROUTINE_WEBHOOK_URL and ROUTINE_WEBHOOK_SECRET on
   the bridge host, or into the corresponding private Railway variables.
   The webhook key is for me to copy. Never try to read it, echo credentials,
   dump .env, or send a test POST during setup.

4. Ask whether I want ngrok on the bridge host or paid Railway deployment.
   For ngrok, tell me to set NGROK_AUTHTOKEN and NGROK_DOMAIN privately on
   the host. Start the bridge and npm run tunnel:ngrok on that machine.
   For Railway, follow docs/DEPLOY.md, get my approval before provisioning,
   and have me enter credentials in service variables. Use the generated
   HTTPS origin as PUBLIC_BASE_URL or pass it to doctor with --public-url.

5. Ask to add a Streamable HTTP MCP connector at the public origin plus /mcp.
   Pause for me to review and approve the connector card if prompted. Have me
   enter the generated MCP_BEARER_TOKEN directly as the Authorization header
   in the custom connector settings. I can enter the raw token or Bearer
   followed by the token. Never read or reveal the token.

6. Run node dist/main/cli.js doctor on the bridge host, or inside the hosted
   service, with the public HTTPS origin. Resolve failures before the first
   test. Once the installed bridge exposes discord_approve_pairing, have me
   DM the Discord app, then privately confirm the resulting pairing code and
   the account I intend to authorize. Approve only that requested code and
   have me send a second DM to verify the reply. If the tool is unavailable,
   use an allowlisted server mention for the initial test.

Report what you verified. Keep account creation, private credential entry,
Discord installation, approval cards, and the first Discord DM in my hands.
```

For manual steps, see [Agent-assisted setup](AGENT-SETUP.md) and the
[deployment guide](docs/DEPLOY.md). DM pairing requires a bridge version
that provides the approval tool.
