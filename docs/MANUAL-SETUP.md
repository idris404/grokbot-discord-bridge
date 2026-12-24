# Manual setup

Use this fallback if Grok Bot has no browser, Discord blocks automation,
a check cannot be cleared, or you prefer to create the app yourself.

For interactive assistance, see [AGENT-SETUP.md](../AGENT-SETUP.md). For settings, see [Configuration](CONFIGURATION.md).

Run locally on an always-on machine with stdio on the same machine, or see the [deployment guide](DEPLOY.md) for GHCR images and paid, usage-based Railway and Fly.io hosting.

## Repository access

This repository is private, so `git clone` fails without authenticated GitHub credentials. To grant access, the repository owner either invites the tester as a GitHub collaborator (so they can clone with their own authenticated SSH or HTTPS credentials) or provides a source archive (for example a tarball or zip) to unpack on the bridge host.

## Setup wizard and diagnostics

From a checkout, use Node 24 or later:

```sh
npm ci
npm run build
node dist/main/cli.js init
```

The packaged CLI exposes the same commands as `grokbot-discord-bridge init`,
`grokbot-discord-bridge start`, `grokbot-discord-bridge up`,
`grokbot-discord-bridge invite-url [appId]`, and
`grokbot-discord-bridge doctor`. The bridge uses Node's built-in SQLite
driver and can reopen existing bridge databases.

Create a Discord application and copy the Bot token from its **Bot** page
before running `init`. Run `node dist/main/cli.js init --help` (or `-h`) to
view the supported flags. The wizard hides typed input, checks the token and
Message Content Intent, and derives the Application ID automatically via
Discord (`GET https://discord.com/api/v10/applications/@me`). It prints an
invite link and lets you pick a server and text or announcement channel. If
`.env` does not exist yet, it creates one with mode 600; if a regular `.env`
file already exists, `init` loads it automatically and updates it in place
while preserving unrelated keys such as `MCP_PORT`. Leave the generated MCP
token in `.env`. Complete the routine webhook settings before starting. If a
bots JSON config already exists, it still takes precedence over the wizard's
allowlist and webhook settings.

### Non-interactive setup

Put `DISCORD_BOT_TOKEN` in `.env` or supply it through the process environment,
then run:

```sh
node dist/main/cli.js init --non-interactive --all-channels --json
```

Use `--all-channels` only when you want every channel in the selected guild.
For one channel, pass `--guild-id ID --channel-id ID` or set
`DISCORD_GUILD_ID` and `DISCORD_CHANNEL_ID`. With a single eligible guild or
channel, the CLI can select it automatically. Set the optional webhook URL,
webhook secret, or existing MCP token in `.env` or the environment.
`PUBLIC_BASE_URL` or `--public-url URL` sets the optional remote HTTP origin.

If the bot has yet to join the chosen server, `--json` returns
`status: "invite_required"` and the invite URL without writing a file. Open
the invite and rerun. On success, the JSON result shows IDs, the connector
URL, and masked credential fields. Skip the URL for stdio. The proxy loads its
credential locally.

When a regular `.env` file already exists, `init` loads and updates it in place
without needing `--update` (`--update` remains accepted for backward
compatibility). It keeps unrelated values such as `MCP_PORT` and any existing
valid `MCP_BEARER_TOKEN` unless you supply a replacement, rewrites dotenv
formatting with mode 600, and uses one guild and channel selection in place of
any previous plural lists. Placeholder values copied from `.env.example` (such
as `replace-with-discord-bot-token`, `replace-with-a-long-random-mcp-token`,
`replace-with-webhook-token`, or `https://example.invalid/routine`) are
rejected before contacting Discord so you can replace or remove them first.
If deriving the Application ID from Discord fails, `init` falls back to an
existing `DISCORD_APPLICATION_ID`, prompts in interactive mode, or exits with a
clear error in non-interactive mode.

### Providing `DISCORD_BOT_TOKEN` without echo

Keep the bot token out of chat, command arguments, output, logs, and screenshots.

- **Grok Bot vault environment secret (owner + agent):** The bridge owner stores the token in the Grok Bot vault as an environment secret (for example `TEST_DISCORD_BOT_TOKEN`). The agent then writes it into `.env` on the bridge host without echoing or printing it:

  ```sh
  (umask 077 && printf 'DISCORD_BOT_TOKEN=%s\n' "${TEST_DISCORD_BOT_TOKEN:?}" >> .env)
  chmod 600 .env
  ```

  If `.env` already has a `DISCORD_BOT_TOKEN` line, remove or replace that line first instead of appending a duplicate. `init` reads the token from the existing `.env`, and a value defined there wins over a `DISCORD_BOT_TOKEN` exported in the environment. Never print the variable or dump `.env`.
- **Private-terminal alternative (typed by the bridge owner):** On the bridge host, the bridge owner—not the agent, and never in chat—enters the token directly in their own private `bash` terminal so keystrokes are not echoed:

  ```sh
  umask 077
  read -rsp 'Discord bot token: ' T; printf 'DISCORD_BOT_TOKEN=%s\n' "$T" >> .env; unset T
  ```

  Run `chmod 600 .env` if `.env` already existed. Run `init` next: it loads the existing `.env` automatically (no `--update` needed), keeps the token and fills in the remaining settings.

## 1. Create and install a Discord app manually

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications). Make sure the app has a bot user and **Guild Install** is enabled. Copy the **Application ID** and enter the **Bot token** privately in the hidden wizard prompt or the bridge host's mode-600 `.env`. Reset a deployed bot's token only if you intend to rotate it. Use a test server and an account that can install the app there. [Discord application setup](https://docs.discord.com/developers/quick-start/getting-started)
2. Enable and save **Message Content Intent** under **Privileged Gateway Intents** on the Bot page. The bridge requests the Guilds, Guild Messages, Direct Messages, and Message Content Gateway intents. [Discord Gateway intent settings](https://docs.discord.com/developers/events/gateway#privileged-intents)
3. With Node 24 or later, install dependencies and generate the server invite. Replace the sample application ID with yours, or omit it when `DISCORD_APPLICATION_ID` or `DISCORD_BOT_TOKEN` is already set in `.env` (in which case `invite-url` derives the ID via Discord).

   ```sh
   node --version
   npm ci
   npm run invite-url -- 100000000000000001
   ```

   Open the printed URL and install the app in the test server. The URL uses `bot` and `applications.commands` scopes and requests the channel, thread, history, file, and reaction permissions the bridge uses. Messages are sent by the installed app's bot account. Discord controls the APP badge on that identity. [Discord OAuth2 bot installation](https://docs.discord.com/developers/topics/oauth2#bot-authorization-flow)
4. Use Discord Developer Mode to copy the test guild, channel, and user IDs, plus role IDs if you restrict guild senders. Use string IDs in configuration.

## 2. Configure the bridge

Follow the [configuration reference](CONFIGURATION.md#2-configure-the-bridge).

If you copy `.env.example` to `.env` instead of letting `init` create a fresh file, note that `.env.example` contains placeholder values (such as `replace-with-*` tokens and `https://example.invalid/routine`). Replace every required placeholder and remove unused placeholder entries before running `init` or starting the bridge.

On shared hosts, exported shell or host environment variables do not override values defined in `.env` (or an explicit `--env-file PATH`): the env file wins, and keys it does not define still come from the inherited environment. Run `doctor` to see `[WARN]` lines naming any inherited bridge variables that differ from the env file or are set only in the inherited environment; see [Environment file precedence](CONFIGURATION.md#environment-file-precedence) and [Troubleshooting](TROUBLESHOOTING.md#common-setup-issues).

## 3. Configure the Grok Bot routine webhook

Follow the [webhook configuration reference](CONFIGURATION.md#3-configure-the-grok-bot-routine-webhook).

When Grok Bot creates a webhook-triggered routine during setup, the routine webhook secret only becomes available to the agent on its next turn after the routine is created. Expect a short wait before that next turn, or have the bridge owner copy the URL and Bearer secret from the routine's **Webhook** section directly into `ROUTINE_WEBHOOK_URL` and `ROUTINE_WEBHOOK_SECRET` in `.env`.

## 4. Start the bridge and connect MCP

Start from the repository root. `npm start` reads `.env` when present, and values defined in `.env` (or an explicit `--env-file PATH`) take precedence over inherited environment variables while unset variables keep their inherited values (see [Environment file precedence](CONFIGURATION.md#environment-file-precedence)). Use `npm run up` (or `grokbot-discord-bridge up`) for supervised local execution that builds `dist/` automatically when missing, restarts the bridge on unexpected exits with exponential backoff (1s–30s, resetting after 60s of stable uptime), and forwards `SIGINT` and `SIGTERM` cleanly.

```sh
npm run build
npm start
# Or run under the local supervisor:
npm run up
```

Or use Docker Compose with its non-root Node 24 image and persistent `bridge-data` volume:

```sh
docker compose up --build -d bridge
curl -fsS http://127.0.0.1:3030/healthz
```

The listener starts after Discord is ready and command registration completes. Health returns `{"ok":true}` when the listener is available.

### Same machine (default)

Keep one daemon running. Check that `node dist/main/cli.js --help` lists `mcp-stdio`. The connector needs Node 24+ and the built CLI on the box, even when Docker runs the daemon. For a checkout at `/opt/bridge`, use these stdio connector settings, replacing both paths with your own.

```json
{
  "command": "node",
  "args": ["--env-file=/opt/bridge/.env", "/opt/bridge/dist/main/cli.js", "mcp-stdio"],
  "execution_target": "box"
}
```

Omit the first argument if the connector runs in the bridge directory. Keep the file private (mode 600). The proxy reads `MCP_BEARER_TOKEN` and the listener settings locally. Match the daemon’s port and allow loopback if you restrict `MCP_ALLOWED_IPS`. Run `node dist/main/cli.js doctor` on the host. A skipped public check is expected. Verify the saved connector can list `discord_reply`.

To run a second bridge on the same machine (for example, a test instance alongside an existing bridge on port `3030`), set a different `MCP_PORT` in the second checkout's `.env` (such as `MCP_PORT=3031`) and use a separate checkout directory and `SQLITE_PATH`. Both the bridge daemon (`npm start` or `npm run up`) and the `mcp-stdio` proxy read `MCP_PORT` from `.env`, so setting it there keeps both aligned; verify health at `http://127.0.0.1:<MCP_PORT>/healthz`.

### Remote Streamable HTTP

For a separate box, use a tunnel or [host the bridge on Railway](DEPLOY.md). For ngrok, set `NGROK_AUTHTOKEN` and `NGROK_DOMAIN` in `.env`, then run `npm run tunnel:ngrok` in a second terminal. If you already use Tailscale, `npm run tunnel:tailscale` starts a public Funnel on your device's `ts.net` hostname. The [tunnel guide](TUNNELS.md) covers both, the optional ngrok Compose profile, and Cloudflare named tunnels.

Use a stable hostname for the Grok Bot connector. Cloudflare Quick Tunnels, anonymous Serveo tunnels, and free localhost.run tunnels are suited to short tests. A changed or expired hostname, throttling, or DNS returning NXDOMAIN can break the saved MCP connection. See the [provider details](TUNNELS.md#temporary-tunnels).

In a Grok Bot connector that supports custom request headers, select **Streamable HTTP**, set the URL to `https://<tunnel-host>/mcp`, and set `Authorization: Bearer <MCP_BEARER_TOKEN>`. The server uses stateless JSON-RPC POST. The connector must support that transport and custom authorization headers. Clients can also send the raw token as `Authorization: <MCP_BEARER_TOKEN>`.

### Tools on either transport

| MCP tool | Inputs |
| --- | --- |
| `discord_reply` | `channelId`, `content` (a string or [1–5 short messages](CONFIGURATION.md#multi-message-replies)), and at least one of `conversationKey`, `replyToMessageId`, or legacy `messageId`. Only the first message uses the optional reference. |
| `discord_send` | Exactly one of `channelId` or `userId`, plus `content` and optional `conversationKey`. |
| `discord_typing` | `channelId`, optional `conversationKey`. |
| `discord_edit_message` | `channelId`, `messageId`, nonblank `content` up to 2,000 characters, optional `conversationKey`. Bot authorship required. |
| `discord_delete_message` | `channelId`, `messageId`, optional `conversationKey`. Permanently removes one message authored by this bot. |
| `discord_fetch_attachment` | `channelId`, `messageId`, `attachmentId`, optional `conversationKey`. Returns image content or UTF-8 text. |
| `discord_history` | `channelId`, optional `limit` (1–100, default 10), optional `conversationKey`. |
| `discord_react` | `channelId`, `messageId`, `emoji`, optional `conversationKey`. |
| `discord_send_file` | Exactly one of `channelId` or `userId`, plus `filename`, padded standard `base64`, optional `caption` (up to 2,000 characters), and optional `conversationKey`. |
| `discord_approve_pairing` | `code` (6-character pairing code shown to an unapproved DM sender). Consumes the unexpired code and adds the user to the SQLite DM allowlist. |

For role-restricted guilds, pass the matching conversation key for every tool so the bridge can recheck the user's current roles. Set `userId` only for an allowlisted or paired DM recipient.

### DM pairing

Static DM allowlists (`DISCORD_DM_USER_ID`, `DISCORD_DM_USER_IDS`, and `allowlist.dmUserIds`) continue to grant immediate DM access. When an unlisted Discord user sends a DM to the bot, the bridge does not call the routine webhook; instead, it replies with a single-use 6-character pairing code valid for 10 minutes (rate-limited to one prompt per minute and five per rolling hour per user, 30 globally per hour). After the sender shares that code with the bridge owner, calling `discord_approve_pairing` with `code` records the user in SQLite (`dm_allowlist`, schema v5) so future DMs, slash commands in DMs, and outbound DM tools stay authorized across restarts. DMs use `routing.defaultBotId` (`primary` in single-bot mode) unless `/ask bot:<name>` selects a specific bot.
