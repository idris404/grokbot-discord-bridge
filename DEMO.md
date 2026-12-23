# 20-second demo

Show a Discord mention using recent channel context, followed by a proactive reminder in DM from the same self-hosted bridge. The timestamps are a recording plan. Rehearse the routine's actual latency and time the reminder before recording.

| Time | Show | Action |
| --- | --- | --- |
| 0–12s | `#game-night-test`, recent messages, typing indicator, then a short plan in a reply to the mention | Start on synthetic context such as “Friday at 8 PM, four players” and “We have 90 minutes and want one team game.” Send a real Discord mention, `@<test-bot> Make a game-night plan using the messages above.` Show the routine's reply under the mention in the same channel. |
| 12–20s | Your existing DM with the test bot | Switch to the DM before the rehearsed due time. Show the reminder arriving as the Grok Bot routine calls MCP `discord_send` with the allowlisted user's `userId`, the DM conversation's `conversationKey`, and the reminder text. |

## Pre-flight

- Supply a test Discord app and Bot token, a test guild and channel, your DM user ID, and any required role ID. Enable Message Content Intent and grant the invite permissions in the test channel. Install the app with `npm run invite-url -- <application-id>` using your actual application ID in place of the placeholder.
- Supply a Grok Bot Routine Webhook URL and its configured credential if applicable. Set up a compatible Streamable HTTP connector with the separate MCP Bearer token. Configure the routine to use the [routine prompt and payload mapping](docs/CONFIGURATION.md#3-configure-the-grok-bot-routine-webhook).
- Add the test channel to the guild allowlist and your test account to `dmUserIds`. If a guild role list is present, make sure the test account has an allowed role. Keep `historyLimit` above zero. Seed the game night messages in the test channel and keep the payload synthetic.
- In the existing DM, run `/remind when:in 1 minute message:Game night starts soon. Bring your party game.` or use an explicit future timestamp with a timezone offset. Verify the routine accepted the request and scheduled the `discord_send` call. Time the recording so the due time falls in seconds 12–20. Do a rehearsal first and wait past the configured per-user cooldown before sending the mention.
- Check that the reminder callback uses the DM conversation's key, not the guild channel's key. If the routine cannot schedule proactive calls, the second scene is blocked until you configure a routine that can.

## Run

From the repository root, copy and edit the placeholders if you have no local configuration. Set `NGROK_AUTHTOKEN` and `NGROK_DOMAIN` before starting the [ngrok Compose profile](docs/TUNNELS.md#ngrok-with-docker-compose).

```sh
test -e .env || cp .env.example .env
test -e bots.config.json || cp bots.config.example.json bots.config.json
docker compose --profile ngrok up --build -d
curl -fsS http://127.0.0.1:3030/healthz
docker compose logs -f ngrok
```

Wait until the bridge is healthy, then use `https://<NGROK_DOMAIN>/mcp` with your configured hostname and configure `Authorization: Bearer <MCP_BEARER_TOKEN>` in the connector. Confirm the connector lists all seven tools, including `discord_approve_pairing`. The bridge registers its slash commands on startup. If you need to run registration separately with the local configuration, use:

```sh
npm ci
node --env-file=.env --import tsx src/main/register-commands.ts
```

When the demo is finished, stop the test stack and leave the SQLite volume in place:

```sh
docker compose --profile ngrok down
```
